import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadFrozenCorpus, readJsonFile, writeJsonFile } from "./fixture-files.js";
import { canonicalJson, contentHash, traceHash } from "./hash.js";
import {
  assertCompleteTurnUsage, assertEvaluationDatabasePath, COST_EPSILON, evaluationMcpConfig, evaluationPrompt, inspectInvestigatorEvents, mergeRecoveredEvents,
  planRuns, SYNTHETIC_RUN_TOKEN_ALLOWANCE, usageCost,
} from "./runner-core.js";
import type { EvaluationUsage } from "./runner-core.js";
import { scoreEvaluationWithSplits, type PredictionRecord } from "./score.js";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function predictionPath(output: string, runId: string) {
  return join(output, "predictions", `${runId.replaceAll("/", ".")}.json`);
}

async function main() {
  const directory = resolve(option("--corpus") ?? "evaluation/synthetic");
  const split = (option("--split") ?? "discovery") as "discovery" | "confirmation" | "all";
  if (!["discovery", "confirmation", "all"].includes(split)) throw new Error("--split must be discovery, confirmation or all");
  const output = resolve(option("--output") ?? join(directory, "runs", split));
  const { manifest, traces } = loadFrozenCorpus(directory);
  const protocol = readJsonFile(join(directory, "protocol.json")) as Record<string, unknown>;
  const allPlanned = planRuns(manifest, "all");
  if (protocol.corpus_id !== manifest.corpus_id
    || protocol.scenario_count !== manifest.scenarios.length
    || protocol.discovery_scenarios !== manifest.scenarios.filter((scenario) => scenario.split === "discovery").length
    || protocol.confirmation_scenarios !== manifest.scenarios.filter((scenario) => scenario.split === "confirmation").length
    || protocol.total_runs !== allPlanned.length) {
    throw new Error("Frozen protocol does not match the corpus and run plan");
  }
  const planned = planRuns(manifest, split);
  const live = process.argv.includes("--live");
  const estimate = Number(process.env.AGENTLENS_EVAL_COST_USD);
  const summary = {
    corpus_id: manifest.corpus_id,
    protocol_sha256: contentHash(protocol),
    split,
    scenarios: new Set(planned.map((run) => run.scenario_id)).size,
    runs: planned.length,
    full_trace_repeats_first: true,
    output,
    provider_model: "read from the registered investigator only after live approval",
    estimated_cost_usd: Number.isFinite(estimate) && estimate >= 0 ? estimate : null,
  };
  if (!live) {
    console.log(JSON.stringify(summary, null, 2));
    console.log("Dry run only. A paid/external run requires --live and AGENTLENS_EVAL_APPROVED=1 after plan approval.");
    return;
  }
  if (process.env.AGENTLENS_EVAL_APPROVED !== "1") throw new Error("Refusing live model calls without AGENTLENS_EVAL_APPROVED=1");
  if (!Number.isFinite(estimate) || estimate < 0) throw new Error("Set AGENTLENS_EVAL_COST_USD to the approved estimated cost");

  const configPath = join(output, "config.json");
  const dbPath = join(output, "synthetic.db");
  assertEvaluationDatabasePath(dbPath, process.env.AGENTLENS_DB);
  if (existsSync(dbPath) && !existsSync(configPath)) {
    throw new Error("Refusing an existing database without an evaluation config; choose a new output directory");
  }
  mkdirSync(join(output, "predictions"), { recursive: true });
  process.env.AGENTLENS_DB = dbPath;

  // These imports open the evaluation database, so they must follow the path guard.
  const [{ TrueForge }, { db }, { assertOnlySyntheticSessions, generateSyntheticCorpus }, { startMcpServer }, { sessionInvestigationPrompt }, { maskText }, { loadPrices, priceFor }] = await Promise.all([
    import("@truefoundry/trueforge-sdk"),
    import("../db.js"),
    import("./corpus-store.js"),
    import("../mcp.js"),
    import("../investigations.js"),
    import("../redact-secrets.js"),
    import("../prices.js"),
  ]);
  const selectedManifest = { ...manifest, scenarios: manifest.scenarios.filter((scenario) => split === "all" || scenario.split === split) };
  assertOnlySyntheticSessions(selectedManifest.scenarios.map((scenario) => scenario.session_id));
  const generated = generateSyntheticCorpus(split);
  if (canonicalJson(generated.manifest) !== canonicalJson(selectedManifest)) throw new Error("Generated corpus differs from frozen fixtures");

  const snapshotStatement = db.prepare(
    `INSERT OR IGNORE INTO investigation_snapshots (id, session_id, revision, snapshot) VALUES (?, ?, 0, ?)`,
  );
  for (const scenario of manifest.scenarios) {
    for (const arm of Object.keys(scenario.traces) as (keyof typeof scenario.traces)[]) {
      const run = planned.find((candidate) => candidate.scenario_id === scenario.id && candidate.arm === arm);
      if (!run) continue;
      snapshotStatement.run(run.snapshot_id, scenario.session_id, JSON.stringify(traces[scenario.id][arm]));
      const stored = db.prepare(`SELECT snapshot FROM investigation_snapshots WHERE id = ?`).get(run.snapshot_id) as { snapshot: string };
      if (traceHash(JSON.parse(stored.snapshot)) !== run.trace_sha256) throw new Error(`Stored snapshot hash changed for ${run.run_id}`);
    }
  }
  const initialReports = (db.prepare(`SELECT COUNT(*) AS n FROM reports`).get() as { n: number }).n;
  if (initialReports !== 0) throw new Error("Synthetic evaluation database must start with no reports");

  const port = Number(process.env.AGENTLENS_EVAL_MCP_PORT ?? 8891);
  const mcp = startMcpServer(port, { requireSnapshot: true, reportOnly: true });
  const trueforgeUrl = process.env.TRUEFORGE_URL ?? "http://localhost:8790";
  const mcpName = "agentlens-synthetic-eval";
  const mcpUrl = `http://localhost:${port}/mcp`;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${trueforgeUrl}/api/v1${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
    return response.json();
  };

  try {
    const servers = await api("GET", "/settings/mcp-servers");
    const existing = servers.data?.find((server: any) => (server.manifest?.name ?? server.name) === mcpName);
    if (existing && (existing.manifest?.url ?? existing.url) !== mcpUrl) throw new Error(`${mcpName} is registered with a different URL`);
    if (!existing) {
      await api("POST", "/settings/mcp-servers", {
        manifest: { type: "remote", name: mcpName, url: mcpUrl, description: "Report-only synthetic investigator evaluation" },
      });
    }

    const client = new TrueForge({ baseUrl: trueforgeUrl, maxRetries: 0 });
    const { data: agents } = await client.agents.list();
    // The SDK list response is narrowed to the manifest fields used below.
    const investigator = (agents as any[]).find((agent) => agent.name === "investigator");
    if (!investigator) throw new Error("Registered investigator agent not found");
    const originalSpec = investigator.manifest;
    if (originalSpec.mcpServers?.length !== 1) throw new Error("Expected the investigator to use exactly one AgentLens MCP server");
    await loadPrices();
    const models = await api("GET", "/models");
    const configuredModel = models.data?.find((model: any) => model.name === originalSpec.model.name);
    const price = priceFor(originalSpec.model.name) ?? priceFor(configuredModel?.model_id);
    if (!price) throw new Error(`No current token price found for ${originalSpec.model.name}; refusing unbudgeted model calls`);
    const perRunAllowance = usageCost(SYNTHETIC_RUN_TOKEN_ALLOWANCE, price);
    const spec = {
      ...originalSpec,
      mcpServers: [evaluationMcpConfig(mcpName)],
    };
    const config = {
      schema_version: 1,
      corpus_id: manifest.corpus_id,
      corpus_manifest_sha256: contentHash(manifest),
      protocol_sha256: contentHash(readJsonFile(join(directory, "protocol.json"))),
      split,
      model: originalSpec.model,
      runtime_config: originalSpec.config ?? null,
      instructions_sha256: contentHash(originalSpec.instructions ?? ""),
      mcp: spec.mcpServers[0],
      report_only: true,
      estimated_cost_usd: estimate,
      approved_cost_ceiling_usd: estimate,
      per_run_token_allowance: SYNTHETIC_RUN_TOKEN_ALLOWANCE,
      per_run_allowance_usd: perRunAllowance,
      price_per_million_usd: price,
    };
    if (existsSync(configPath) && canonicalJson(readJsonFile(configPath)) !== canonicalJson(config)) {
      throw new Error("Existing run configuration differs; choose a new output directory");
    }
    writeJsonFile(configPath, config);
    writeJsonFile(join(output, "plan.json"), { ...summary, provider_model: originalSpec.model, runs: planned });
    copyFileSync(join(directory, "limitations.md"), join(output, "limitations.md"));
    copyFileSync(join(directory, "protocol.json"), join(output, "protocol.json"));

    let derivedCost = 0;
    let pricedRuns = 0;
    const existingRuns = new Set<string>();
    const writeCost = () => writeJsonFile(join(output, "cost.json"), {
      method: "derived from recorded token usage and the configured per-million-token price",
      approved_cost_ceiling_usd: estimate,
      per_run_allowance_usd: perRunAllowance,
      derived_cost_usd: derivedCost,
      price_per_million_usd: price,
      priced_runs: pricedRuns,
    });
    // Account for every saved run before any new model call, including gaps.
    for (const run of planned) {
      const path = predictionPath(output, run.run_id);
      if (!existsSync(path)) continue;
      const existing = readJsonFile(path) as PredictionRecord;
      if (existing.run_id !== run.run_id || existing.trace_sha256 !== run.trace_sha256) {
        throw new Error(`Existing prediction identity or hash changed: ${run.run_id}`);
      }
      if (!existing.usage || existing.usage_complete !== true) {
        throw new Error(`Existing prediction has incomplete token usage: ${run.run_id}`);
      }
      const existingCost = usageCost(existing.usage, price);
      if (existingCost > perRunAllowance + COST_EPSILON) throw new Error(`Existing prediction exceeds the per-run allowance: ${run.run_id}`);
      derivedCost += existingCost;
      pricedRuns++;
      existingRuns.add(run.run_id);
    }
    if (derivedCost > estimate + COST_EPSILON) throw new Error(`Existing predictions exceed the approved cost ceiling at $${derivedCost.toFixed(4)}`);
    writeCost();
    const recordCost = (usage: PredictionRecord["usage"]) => {
      if (!usage) throw new Error("Prediction is missing token usage; cannot enforce the approved cost ceiling");
      const runCost = usageCost(usage, price);
      derivedCost += runCost;
      pricedRuns++;
      writeCost();
      if (runCost > perRunAllowance + COST_EPSILON) throw new Error(`Per-run allowance exceeded at $${runCost.toFixed(4)}`);
    };

    for (const run of planned) {
      if (existingRuns.has(run.run_id)) {
        console.log(`skip ${run.run_id}`);
        continue;
      }
      if (derivedCost + perRunAllowance > estimate + COST_EPSILON) {
        throw new Error(`Approved budget lacks the $${perRunAllowance.toFixed(4)} allowance for ${run.run_id}; no model call will start`);
      }
      const path = predictionPath(output, run.run_id);
      const scenario = manifest.scenarios.find((candidate) => candidate.id === run.scenario_id)!;
      const base: PredictionRecord = {
        ...run,
        status: "execution-failure",
        usage_complete: false,
      };
      const usage = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
      // TrueForge deltas and their final model.message share a message id;
      // later records replace fragments of the same message rather than adding calls.
      const messageUsages = new Map<string, EvaluationUsage>();
      let aggregateUsage: EvaluationUsage | undefined;
      let maxObservedCost = 0;
      let hasUsage = false;
      let sawTerminal = false;
      let sawPaused = false;
      // A crash after turn acceptance must leave an incomplete, resume-blocking record.
      base.usage = usage;
      writeJsonFile(path, base);
      try {
        const { data: session } = await client.sessions.create({ agent: { spec } });
        const prompt = evaluationPrompt(
          manifest,
          sessionInvestigationPrompt(run.investigation_id, scenario.session_id, run.snapshot_id),
        );
        const timeout = Number(process.env.AGENTLENS_EVAL_TIMEOUT_SECONDS ?? 600);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error("investigator turn timed out")), timeout * 1000);
        const checkAllowance = () => {
          // Intermediate totals can only ratchet upward; a transient overage cannot disappear.
          maxObservedCost = Math.max(maxObservedCost, usageCost(usage, price), aggregateUsage ? usageCost(aggregateUsage, price) : 0);
          if (maxObservedCost > perRunAllowance + COST_EPSILON) {
            controller.abort(new Error("per-run token allowance exceeded"));
            throw new Error("Per-run token allowance exceeded; aborting the investigator stream");
          }
        };
        const recordMessageUsage = (message: Record<string, any>) => {
          // Deltas without usage are normal; present usage must be complete.
          if (!message.usage) return;
          if (!message.id || message.usage.inputTokens === undefined || message.usage.outputTokens === undefined) {
            throw new Error("Message usage is missing an id or input/output tokens");
          }
          messageUsages.set(message.id, {
            input: Number(message.usage.inputTokens),
            output: Number(message.usage.outputTokens),
            cache_read: Number(message.usage.cacheReadTokens ?? 0),
            cache_write: Number(message.usage.cacheWriteTokens ?? 0),
          });
          for (const key of ["input", "output", "cache_read", "cache_write"] as const) {
            usage[key] = [...messageUsages.values()].reduce((sum, current) => sum + current[key], 0);
          }
          hasUsage = true;
          checkAllowance();
        };
        const recordTurnMetrics = (metrics: Record<string, any>) => {
          const input = metrics.totalInputTokens ?? metrics.total_input_tokens;
          const output = metrics.totalOutputTokens ?? metrics.total_output_tokens;
          if (input === undefined || output === undefined) throw new Error("Turn metrics are missing input/output token totals");
          // Raw turns use snake_case, SDK turns use camelCase. Never accept an
          // aggregate that undercounts the message-level usage already observed.
          aggregateUsage = {
            input: Number(input),
            output: Number(output),
            cache_read: Number(metrics.totalCacheReadTokens ?? metrics.total_cache_read_tokens ?? 0),
            cache_write: Number(metrics.totalCacheWriteTokens ?? metrics.total_cache_write_tokens ?? 0),
          };
          for (const key of ["input", "output", "cache_read", "cache_write"] as const) {
            if (aggregateUsage[key] < usage[key]) throw new Error(`Turn metrics undercount ${key} token usage`);
          }
          hasUsage = true;
          checkAllowance();
        };
        const stream = await client.sessions.createTurnStream(session.id, {
          input: [{ type: "user.message", content: prompt }],
        }, {
          timeoutInSeconds: timeout,
          abortSignal: controller.signal,
          stream: { reconnectionEnabled: false },
        });
        const events: unknown[] = [];
        let turnId: string | undefined;
        let recovered = false;
        const recoverPausedTurn = async () => {
          if (recovered) return;
          if (!turnId) throw new Error("Stream did not identify its turn");
          // Raw API types are version-dependent; only the narrow fields used
          // here are accepted, with array/status validation before merging.
          const turns = await api("GET", `/sessions/${session.id}/turns`);
          if (!Array.isArray(turns.data)) throw new Error("Malformed turns response from TrueForge");
          const current = turns.data.find((turn: any) => turn.id === turnId);
          if (!current || typeof current.state !== "object" || current.state === null || Array.isArray(current.state) || current.state.status !== "paused") {
            throw new Error("Investigator turn is not paused at approval");
          }
          if (current.state.metrics && (typeof current.state.metrics !== "object" || Array.isArray(current.state.metrics))) {
            throw new Error("Malformed turn metrics from TrueForge");
          }
          const persisted = await api("GET", `/sessions/${session.id}/turns/${turnId}/events?order=asc`);
          if (!Array.isArray(persisted.data)) throw new Error("Malformed turn-events response from TrueForge");
          const completeEvents = persisted.data.map((event: any) => ({
            ...event,
            turnId: event.turnId ?? event.turn_id ?? turnId,
            toolCalls: event.toolCalls ?? event.tool_calls,
            toolCallId: event.toolCallId ?? event.tool_call_id,
          }));
          if (!completeEvents.some((event: any) => event.type === "turn.update")) {
            completeEvents.push({ type: "turn.update", state: current.state });
          }
          // Deltas can have empty argument fragments. Merge only content that
          // preserves or completes the live evidence, rejecting true conflicts.
          events.splice(0, events.length, ...mergeRecoveredEvents(events, completeEvents));
          recovered = true;
          sawPaused = true;
          sawTerminal = true;
          if (current.state.metrics) recordTurnMetrics(current.state.metrics);
        };
        let streamFailure: unknown;
        try {
          for await (const event of stream) {
            events.push(event);
            // SDK stream variants and raw recovery shapes differ by TrueForge
            // version; optional fields are validated at each use below.
            const message = event as any;
            if (message.type === "turn.created") turnId = message.turnId ?? message.turn_id;
            if (message.type === "model.message" || message.type === "model.message.delta") recordMessageUsage(message);
            if (message.type === "turn.done") sawTerminal = true;
            if (message.type === "turn.update" && message.state?.status === "paused") {
              sawPaused = true;
              sawTerminal = true;
            }
            if ((message.type === "turn.done" || message.type === "turn.update") && message.state?.metrics) {
              // Turn totals are authoritative and include all message deltas.
              recordTurnMetrics(message.state.metrics);
            }
          }
        } catch (error) {
          streamFailure = error;
        } finally {
          clearTimeout(timer);
        }
        // Only the SDK's known event-validation failure is recoverable; all
        // other stream failures propagate without accepting a partial turn.
        if (streamFailure && (streamFailure as Error).constructor?.name !== "ParseError") throw streamFailure;
        try {
          if (sawPaused || !sawTerminal) await recoverPausedTurn();
        } catch (recoveryError) {
          if (streamFailure) {
            const recoveryText = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
            const streamText = streamFailure instanceof Error ? streamFailure.message : String(streamFailure);
            throw new Error(`${recoveryText}; original stream error: ${streamText}`, { cause: streamFailure });
          }
          throw recoveryError;
        }
        if (aggregateUsage) Object.assign(usage, aggregateUsage);
        assertCompleteTurnUsage(sawTerminal, hasUsage);
        base.usage_complete = true;
        if (!turnId) throw new Error("Investigator stream has no turn id for approval binding");
        const captured = inspectInvestigatorEvents(events, {
          session_id: scenario.session_id,
          snapshot_id: run.snapshot_id,
          investigation_id: run.investigation_id,
          turn_id: turnId,
        });
        if ("error" in captured) {
          base.error = maskText(captured.error);
        } else {
          base.status = "ok";
          base.report = JSON.parse(maskText(JSON.stringify(captured.report))) as unknown;
        }
      } catch (error) {
        base.error = maskText(error instanceof Error ? error.message : String(error));
      }
      base.usage = usage;
      writeJsonFile(path, base);
      recordCost(usage);
      if (base.usage_complete !== true) throw new Error(`Incomplete token usage for ${run.run_id}; no further model runs will start`);
      console.log(`${base.status === "ok" ? "captured" : "failed"} ${run.run_id}; derived cost $${derivedCost.toFixed(4)}`);
      if (derivedCost > estimate + COST_EPSILON) throw new Error(`Approved cost ceiling exceeded at $${derivedCost.toFixed(4)}; no further model runs will start`);
    }

    const predictions = readdirSync(join(output, "predictions"))
      .filter((file) => file.endsWith(".json"))
      .sort()
      .map((file) => readJsonFile(join(output, "predictions", file)) as PredictionRecord);
    const reports = (db.prepare(`SELECT COUNT(*) AS n FROM reports`).get() as { n: number }).n;
    if (reports !== 0) throw new Error(`Report-only evaluation wrote ${reports} reports`);
    const scenarios = manifest.scenarios.filter((scenario) => split === "all" || scenario.split === split);
    const scores = scoreEvaluationWithSplits({ ...manifest, scenarios }, traces, predictions);
    writeJsonFile(join(output, "scores.json"), { ...scores, split });
    console.log(`Synthetic evaluation artifacts: ${output}`);
  } finally {
    await new Promise<void>((resolveClose) => mcp.close(() => resolveClose()));
    db.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
