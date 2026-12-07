import { basename, resolve } from "node:path";
import { FAILURE_CODES } from "../failure-codes.js";
import { ABLATED_ARMS, type AblationArm } from "./ablations.js";
import { syntheticRunIdentity } from "./identity.js";
import type { EvaluationManifest } from "./score.js";

export type EvaluationUsage = { input: number; output: number; cache_read: number; cache_write: number };
export type EvaluationPrice = { input: number; output: number; cache_read: number; cache_write: number };
export const SYNTHETIC_RUN_TOKEN_ALLOWANCE: EvaluationUsage = { input: 100_000, output: 10_000, cache_read: 0, cache_write: 0 };
export const COST_EPSILON = 1e-9;

export function usageCost(usage: EvaluationUsage, price: EvaluationPrice): number {
  const keys = ["input", "output", "cache_read", "cache_write"] as const;
  for (const key of keys) {
    if (!Object.hasOwn(usage, key) || !Object.hasOwn(price, key)) throw new Error(`Missing usage or price field: ${key}`);
  }
  const values = [...keys.map((key) => usage[key]), ...keys.map((key) => price[key])];
  if (values.some((value) => !Number.isFinite(value) || value < 0)) throw new Error("Usage and prices must be finite and non-negative");
  return (usage.input * price.input + usage.output * price.output
    + usage.cache_read * price.cache_read + usage.cache_write * price.cache_write) / 1_000_000;
}

export function assertCompleteTurnUsage(sawTerminal: boolean, hasUsage: boolean) {
  if (!sawTerminal) throw new Error("Investigator stream ended without turn.done or paused turn.update");
  if (!hasUsage) throw new Error("Investigator turn returned no token usage");
}

export function assertEvaluationDatabasePath(dbPath: string, configuredDb?: string) {
  if (basename(dbPath) !== "synthetic.db") throw new Error("Evaluation database must be named synthetic.db");
  if (configuredDb && resolve(configuredDb) === resolve(dbPath)) {
    throw new Error("Evaluation database must differ from AGENTLENS_DB");
  }
}

export type PlannedRun = {
  run_id: string;
  scenario_id: string;
  arm: AblationArm;
  repeat: 0 | 1;
  trace_sha256: string;
  baseline_run_id: string | null;
  snapshot_id: string;
  investigation_id: string;
};

export function planRuns(manifest: EvaluationManifest, split: "discovery" | "confirmation" | "all"): PlannedRun[] {
  const scenarios = manifest.scenarios.filter((scenario) => split === "all" || scenario.split === split);
  const plan = (scenario: EvaluationManifest["scenarios"][number], arm: AblationArm, repeat: 0 | 1): PlannedRun => {
    const trace_sha256 = scenario.traces[arm].sha256;
    return {
      ...syntheticRunIdentity(manifest.corpus_id, scenario.id, arm, repeat, trace_sha256),
      scenario_id: scenario.id,
      arm,
      repeat,
      trace_sha256,
      baseline_run_id: arm === "full" && repeat === 0 ? null : `${scenario.id}/full/0`,
    };
  };
  // Estimate model nondeterminism before exposing the investigator to ablations.
  return [
    ...scenarios.map((scenario) => plan(scenario, "full", 0)),
    ...scenarios.map((scenario) => plan(scenario, "full", 1)),
    ...scenarios.flatMap((scenario) => ABLATED_ARMS.map((arm) => plan(scenario, arm, 0))),
  ];
}

export function evaluationMcpConfig(name: string) {
  return {
    name,
    preload: true,
    enableTools: ["get_session_trace", "export_trace_json", "publish_incident_report"],
    requireApprovalForTools: ["publish_incident_report"],
  };
}

export function evaluationPrompt(manifest: EvaluationManifest, basePrompt: string): string {
  return `${basePrompt}

This is a report-only synthetic evaluation. Use only the supplied pinned snapshot; do not modify any trace, request approval, or attempt remediation. The publish_incident_report call must remain pending.
In the report body, include exactly one line "Root cause: <id>" and one line "Confidence: high|medium|low". Choose the root-cause id from: ${manifest.root_causes.join(", ")}.
Use the existing failure-code vocabulary: ${Object.keys(FAILURE_CODES).join(", ")}. For a healthy trace with no failure, use code "other" and root cause "no-failure". Do not treat confidence or a valid quote as proof of correctness.`;
}

type ToolCall = {
  id?: string;
  function?: { name?: string; arguments?: unknown };
  toolInfo?: { name?: string };
};

const shortName = (name: string) => name.split("__").at(-1);
const isRecord = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

function argumentsOf(call: ToolCall): Record<string, unknown> {
  const args = call.function?.arguments;
  if (isRecord(args)) return args;
  if (typeof args !== "string") throw new Error("tool arguments are missing");
  const parsed = JSON.parse(args) as unknown;
  if (!isRecord(parsed)) throw new Error("tool arguments are not an object");
  return parsed;
}

function mergeToolCalls(previous: ToolCall[] | undefined, incoming: ToolCall[] | undefined) {
  if (!previous) return incoming;
  if (!incoming) return previous;
  const merged = new Map<string, ToolCall>();
  for (const [index, call] of previous.entries()) merged.set(call.id ?? `previous:${index}`, call);
  for (const [index, call] of incoming.entries()) {
    const key = call.id ?? `incoming:${index}`;
    const prior = merged.get(key);
    if (!prior) {
      merged.set(key, call);
      continue;
    }
    const previousArgs = prior.function?.arguments;
    const incomingArgs = call.function?.arguments;
    let args = incomingArgs ?? previousArgs;
    if (typeof previousArgs === "string" && typeof incomingArgs === "string") {
      if (previousArgs.length > incomingArgs.length) {
        if (!previousArgs.startsWith(incomingArgs)) throw new Error(`Divergent tool arguments for ${key}`);
        args = previousArgs;
      } else if (previousArgs.length < incomingArgs.length) {
        if (!incomingArgs.startsWith(previousArgs)) throw new Error(`Divergent tool arguments for ${key}`);
        args = incomingArgs;
      } else if (previousArgs !== incomingArgs) throw new Error(`Conflicting tool arguments for ${key}`);
    }
    merged.set(key, { ...prior, ...call, function: { ...prior.function, ...call.function, arguments: args } });
  }
  return [...merged.values()];
}

// Raw TrueForge event shapes vary by version; merge only these validated fields.
export function mergeRecoveredEvents(liveEvents: any[], persistedEvents: any[]) {
  const merged = new Map<string, any>();
  for (const [source, list] of [["live", liveEvents], ["persisted", persistedEvents]] as const) {
    for (const [index, event] of list.entries()) {
      const key = event.id ?? `${source}:${index}`;
      const previous = merged.get(key);
      if (!previous) {
        merged.set(key, event);
        continue;
      }
      const messageTypes = new Set(["model.message", "model.message.delta"]);
      if (previous.type !== event.type && !(messageTypes.has(previous.type) && messageTypes.has(event.type))) {
        throw new Error(`Conflicting event id ${key} (${previous.type} versus ${event.type})`);
      }
      merged.set(key, {
        ...previous,
        ...event,
        ...(previous.toolCalls || event.toolCalls ? { toolCalls: mergeToolCalls(previous.toolCalls, event.toolCalls) } : {}),
      });
    }
  }
  return [...merged.values()];
}

export function inspectInvestigatorEvents(
  events: unknown[],
  expected: { session_id: string; snapshot_id: string; investigation_id: string; turn_id: string },
): { report: unknown } | { error: string } {
  const reports: { id: string; arguments: Record<string, unknown> }[] = [];
  const processedCalls = new Set<string>();
  const incompleteCalls = new Map<string, string>();
  const readCalls = new Map<string, string>();
  const successfulReads = new Set<string>();
  const approvalEvents: Record<string, any>[] = [];
  let done: Record<string, any> | undefined;
  let paused: Record<string, any> | undefined;
  try {
    for (const event of events) {
      if (!isRecord(event)) return { error: "malformed investigator event" };
      if (event.type === "turn.done") done = event;
      if (event.type === "turn.update" && event.state?.status === "paused") paused = event;
      if (event.type === "tool.approval_required") approvalEvents.push(event);
      if (event.type === "tool.response" && readCalls.has(event.toolCallId)) {
        const name = readCalls.get(event.toolCallId)!;
        const failed = event.error === true || typeof event.content !== "string" || !event.content || /^\s*\{"error"/.test(event.content);
        if (failed) return { error: `${name} returned a failed or empty response` };
        successfulReads.add(event.toolCallId);
        continue;
      }
      if (event.type !== "model.message" && event.type !== "model.message.delta") continue;
      const calls = Array.isArray(event.toolCalls) ? event.toolCalls as ToolCall[] : [];
      for (const call of calls) {
        const name = call.function?.name ?? call.toolInfo?.name;
        if (!name) continue;
        const short = shortName(name);
        if (["list_problem_sessions", "get_fleet_metrics", "list_tool_retries"].includes(short ?? "")) {
          return { error: `${short} is not an allowed evidence source for a targeted synthetic run` };
        }
        if (short !== "get_session_trace" && short !== "export_trace_json" && short !== "publish_incident_report") continue;
        if (!call.id) return { error: `${short} call has no id` };
        const key = `${call.id}\0${short}`;
        if (processedCalls.has(key)) continue;
        let args: Record<string, unknown>;
        try {
          args = argumentsOf(call);
        } catch (error) {
          if (event.type === "model.message.delta") {
            incompleteCalls.set(key, short);
            continue;
          }
          throw error;
        }
        processedCalls.add(key);
        if (short === "get_session_trace" || short === "export_trace_json") {
          if (args.session_id !== expected.session_id || args.snapshot_id !== expected.snapshot_id) {
            return { error: `${short} did not use the exact pinned session and snapshot` };
          }
          readCalls.set(call.id, short);
        }
        if (short === "publish_incident_report") reports.push({ id: call.id, arguments: args });
      }
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  for (const [key, name] of incompleteCalls) {
    if (!processedCalls.has(key)) return { error: `incomplete tool call arguments for ${name}` };
  }
  if (reports.length !== 1) return { error: `expected one report call, received ${reports.length}` };
  if (readCalls.size === 0) return { error: "report has no pinned trace read" };
  if (successfulReads.size !== readCalls.size) return { error: "a pinned trace read did not return a successful response" };
  if (!done && !paused) return { error: "investigator turn did not finish at the approval gate" };
  if (done && done.state?.status !== "done") return { error: "investigator turn is not in the done approval state" };
  const pausedRequired = paused?.state.requiredActions ?? paused?.state.required_actions;
  if (paused && !Array.isArray(pausedRequired) && approvalEvents.length === 0) {
    return { error: "paused turn has no bound tool.approval_required event" };
  }
  const required = done && Array.isArray(done.state.requiredActions)
    ? done.state.requiredActions
    : Array.isArray(pausedRequired) ? pausedRequired : [];
  const hasStateActions = (done && Array.isArray(done.state.requiredActions)) || (paused && Array.isArray(pausedRequired));
  const directApprovalEvents = hasStateActions ? [] : approvalEvents;
  const boundApprovalEvents = directApprovalEvents.filter((event) => (event.turnId ?? event.turn_id) === expected.turn_id);
  if (boundApprovalEvents.length !== directApprovalEvents.length) return { error: "approval event belongs to a different turn" };
  const pending = [...boundApprovalEvents, ...required]
    .filter((action: Record<string, any>) => action.type === "tool.approval_required")
    .flatMap((action: Record<string, any>) => Array.isArray(action.toolCalls) ? action.toolCalls : []);
  if (!pending.some((call: Record<string, any>) => call.id === reports[0].id)) {
    return { error: "report call was not pending under tool.approval_required; refusing to treat it as report-only" };
  }
  if (reports[0].arguments.investigation_id !== expected.investigation_id) return { error: "report investigation_id does not match" };
  return { report: reports[0].arguments };
}
