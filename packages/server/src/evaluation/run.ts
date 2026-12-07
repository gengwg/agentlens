import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadFrozenCorpus, readJsonFile, writeJsonFile } from "./fixture-files.js";
import { canonicalJson, contentHash, traceHash } from "./hash.js";
import { assertEvaluationDatabasePath, evaluationMcpConfig, evaluationPrompt, inspectInvestigatorEvents, planRuns, usageCost } from "./runner-core.js";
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
  const mcp = startMcpServer(port, { requireSnapshot: true });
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
    const investigator = (agents as any[]).find((agent) => agent.name === "investigator");
    if (!investigator) throw new Error("Registered investigator agent not found");
    const originalSpec = investigator.manifest;
    if (originalSpec.mcpServers?.length !== 1) throw new Error("Expected the investigator to use exactly one AgentLens MCP server");
    await loadPrices();
    const models = await api("GET", "/models");
    const configuredModel = models.data?.find((model: any) => model.name === originalSpec.model.name);
    const price = priceFor(originalSpec.model.name) ?? priceFor(configuredModel?.model_id);
    if (!price) throw new Error(`No current token price found for ${originalSpec.model.name}; refusing unbudgeted model calls`);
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
    const recordCost = (usage: PredictionRecord["usage"]) => {
      if (!usage) throw new Error("Prediction is missing token usage; cannot enforce the approved cost ceiling");
      derivedCost += usageCost(usage, price);
      pricedRuns++;
      writeJsonFile(join(output, "cost.json"), {
        method: "derived from recorded token usage and the configured per-million-token price",
        approved_cost_ceiling_usd: estimate,
        derived_cost_usd: derivedCost,
        price_per_million_usd: price,
        priced_runs: pricedRuns,
      });
    };

    for (const run of planned) {
      const path = predictionPath(output, run.run_id);
      if (existsSync(path)) {
        const existingPrediction = readJsonFile(path) as PredictionRecord;
        if (existingPrediction.run_id !== run.run_id || existingPrediction.trace_sha256 !== run.trace_sha256) {
          throw new Error(`Existing prediction identity or hash changed: ${run.run_id}`);
        }
        recordCost(existingPrediction.usage);
        if (derivedCost > estimate) throw new Error(`Existing predictions exceed the approved cost ceiling at $${derivedCost.toFixed(4)}`);
        console.log(`skip ${run.run_id}`);
        continue;
      }
      if (derivedCost >= estimate) throw new Error(`Approved cost ceiling reached at $${derivedCost.toFixed(4)}; stopping before ${run.run_id}`);
      const scenario = manifest.scenarios.find((candidate) => candidate.id === run.scenario_id)!;
      const base: PredictionRecord = {
        ...run,
        status: "execution-failure",
      };
      const usage = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
      try {
        const { data: session } = await client.sessions.create({ agent: { spec } });
        const prompt = evaluationPrompt(
          manifest,
          sessionInvestigationPrompt(run.investigation_id, scenario.session_id, run.snapshot_id),
        );
        const timeout = Number(process.env.AGENTLENS_EVAL_TIMEOUT_SECONDS ?? 600);
        const stream = await client.sessions.createTurnStream(session.id, {
          input: [{ type: "user.message", content: prompt }],
        }, {
          timeoutInSeconds: timeout,
          abortSignal: AbortSignal.timeout(timeout * 1000),
          stream: { reconnectionEnabled: false },
        });
        const events: unknown[] = [];
        for await (const event of stream) {
          events.push(event);
          const message = event as any;
          if (message.type === "model.message" && message.usage) {
            usage.input += Number(message.usage.inputTokens ?? 0);
            usage.output += Number(message.usage.outputTokens ?? 0);
            usage.cache_read += Number(message.usage.cacheReadTokens ?? 0);
            usage.cache_write += Number(message.usage.cacheWriteTokens ?? 0);
          }
        }
        const captured = inspectInvestigatorEvents(events, {
          session_id: scenario.session_id,
          snapshot_id: run.snapshot_id,
          investigation_id: run.investigation_id,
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
      console.log(`${base.status === "ok" ? "captured" : "failed"} ${run.run_id}; derived cost $${derivedCost.toFixed(4)}`);
      if (derivedCost > estimate) throw new Error(`Approved cost ceiling exceeded at $${derivedCost.toFixed(4)}; no further model runs will start`);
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
