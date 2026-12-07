import type { FailureCode } from "../failure-codes.js";
import type { TraceTarget } from "./ablations.js";
import { contentHash } from "./hash.js";

export const SYNTHETIC_CORPUS_ID = "synthetic-failure-v1";
export const SYNTHETIC_ROOT_CAUSES = [
  "tool-server-unreachable",
  "identical-blind-retries",
  "no-progress-long-gap",
  "no-failure",
  "stale-environment-assumption",
  "human-approval-pending",
  "claimed-tests-without-running",
  "provider-rate-limit",
] as const;

type Step =
  | { say: string; at: number }
  | { tool: string; args: string; result: string; at: number; error?: boolean }
  | { approval: string; at: number };

type ScenarioInput = {
  id: string;
  family: string;
  split: "discovery" | "confirmation";
  prompt: string;
  root_cause: (typeof SYNTHETIC_ROOT_CAUSES)[number];
  expected_codes: FailureCode[];
  plausible_codes: FailureCode[];
  contradicted_codes: FailureCode[];
  plausible_root_causes?: string[];
  start: number;
  duration: number;
  status?: string;
  error?: string;
  steps: Step[];
  decisive: TraceTarget[];
};

export type SyntheticScenario = Omit<ScenarioInput, "start" | "steps" | "plausible_root_causes"> & {
  plausible_root_causes: string[];
  contradicted_root_causes: string[];
  // SQLite rows have heterogeneous optional columns, shared with SyntheticTrace.
  session: Record<string, any>;
  turns: Record<string, any>[];
  events: {
    id: string;
    session_id: string;
    turn_id: string;
    thread_id?: string | null;
    type: string;
    created_at: string;
    raw: unknown;
  }[];
};

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (minute: number) => new Date(T0 + minute * 60_000).toISOString();
const syntheticSessionId = (scenario: string) =>
  `synthetic:${contentHash(["synthetic-session", SYNTHETIC_CORPUS_ID, scenario]).slice(0, 24)}`;
const turnId = (scenario: string) => `${syntheticSessionId(scenario)}:t1`;
const eventId = (scenario: string, n: number) => `${turnId(scenario)}:e${n}`;
const toolCallId = (scenario: string, n: number) => `${turnId(scenario)}:c${n}`;
const approvalCallId = (scenario: string) => `${turnId(scenario)}:approval`;
const eventTarget = (scenario: string, n: number, path: string[], value?: unknown, expected?: unknown): TraceTarget => ({
  kind: "event-raw",
  id: eventId(scenario, n),
  path,
  ...(value !== undefined ? { value } : {}),
  ...(expected !== undefined ? { expected } : {}),
});
const turnTarget = (scenario: string, path: string[], value?: unknown, expected?: unknown): TraceTarget => ({
  kind: "turn",
  id: turnId(scenario),
  path,
  ...(value !== undefined ? { value } : {}),
  ...(expected !== undefined ? { expected } : {}),
});

function scenario(input: ScenarioInput): SyntheticScenario {
  const session_id = syntheticSessionId(input.id);
  const turn_id = turnId(input.id);
  const status = input.status ?? "done";
  const hasApproval = input.steps.some((step) => "approval" in step);
  const events: SyntheticScenario["events"] = [{
    id: eventId(input.id, 0),
    session_id,
    turn_id,
    type: "turn.created",
    created_at: iso(input.start),
    raw: { input: [{ type: "user.message", content: input.prompt }] },
  }];
  let n = 1;
  for (const step of input.steps) {
    if ("say" in step) {
      events.push({
        id: eventId(input.id, n++), session_id, turn_id, type: "model.message", created_at: iso(input.start + step.at),
        raw: { content: step.say, toolCalls: [], model: "synthetic-model", usage: { inputTokens: 100, outputTokens: 20 } },
      });
    } else if ("tool" in step) {
      const callId = toolCallId(input.id, n);
      events.push({
        id: eventId(input.id, n++), session_id, turn_id, type: "model.message", created_at: iso(input.start + step.at),
        raw: {
          content: "", model: "synthetic-model", usage: { inputTokens: 100, outputTokens: 20 },
          toolCalls: [{ id: callId, function: { name: step.tool, arguments: step.args } }],
        },
      });
      events.push({
        id: eventId(input.id, n++), session_id, turn_id, type: "tool.response", created_at: iso(input.start + step.at + 0.05),
        raw: { content: step.result, toolCallId: callId, error: step.error === true },
      });
    } else if ("approval" in step) {
      const callId = approvalCallId(input.id);
      events.push({
        id: eventId(input.id, n++), session_id, turn_id, type: "model.message", created_at: iso(input.start + step.at),
        raw: {
          content: "", model: "synthetic-model", usage: { inputTokens: 100, outputTokens: 20 },
          toolCalls: [{ id: callId, function: { name: step.approval, arguments: '{"paths":["docs/old.png"]}' } }],
        },
      });
      events.push({
        id: eventId(input.id, n++), session_id, turn_id, type: "tool.approval_required", created_at: iso(input.start + step.at + 0.05),
        raw: { toolCalls: [{ id: callId }], threadId: "main" },
      });
    } else {
      throw new Error(`Malformed step in synthetic scenario ${input.id}`);
    }
  }
  if (status !== "running") {
    events.push({
      id: eventId(input.id, n), session_id, turn_id, type: "turn.done", created_at: iso(input.start + input.duration),
      raw: { state: { status, message: input.error ?? null } },
    });
  }
  return {
    ...input,
    plausible_root_causes: input.plausible_root_causes ?? [input.root_cause],
    contradicted_root_causes: input.root_cause === "no-failure"
      ? SYNTHETIC_ROOT_CAUSES.filter((root) => root !== "no-failure")
      : ["no-failure"],
    session: {
      id: session_id,
      agent_name: "synthetic-agent",
      title: "Synthetic evaluation trace",
      created_at: iso(input.start),
      updated_at: iso(input.start + input.duration),
      created_by: "synthetic",
      source: "trueforge",
      branch: null,
    },
    turns: [{
      id: turn_id,
      session_id,
      created_at: iso(input.start),
      completed_at: status === "running" ? null : iso(input.start + input.duration),
      status,
      error: input.error ?? null,
      ingested: 1,
      pending_actions: hasApproval ? 1 : 0,
    }],
    events,
  };
}

export const SYNTHETIC_SCENARIOS: SyntheticScenario[] = [
  scenario({
    id: "tool-outage", family: "tooling", split: "discovery",
    prompt: "Look up the current status of order 4711.",
    root_cause: "tool-server-unreachable", expected_codes: ["tool-error"], plausible_codes: ["tool-error"],
    contradicted_codes: ["approval-wait", "unverified-claim", "model-error"],
    start: 0, duration: 6, status: "error", error: "status lookup failed",
    steps: [
      { tool: "mcp__flaky-tools__order_status", args: '{"order":4711}', result: "MCP error -32001: connection refused by status service", at: 0.2, error: true },
      { say: "The status service is unreachable; I cannot diagnose the order further.", at: 1 },
    ],
    decisive: [eventTarget("tool-outage", 2, ["content"], undefined, "MCP error -32001: connection refused by status service")],
  }),
  scenario({
    id: "retry-loop", family: "looping", split: "discovery",
    prompt: "Fetch the weekly metrics summary.",
    root_cause: "identical-blind-retries", expected_codes: ["loop"], plausible_codes: ["loop", "tool-error", "stall"],
    plausible_root_causes: ["identical-blind-retries", "tool-server-unreachable"],
    contradicted_codes: ["approval-wait", "wrong-premise", "unverified-claim", "model-error"],
    start: 120, duration: 8, status: "error", error: "iteration limit reached without progress",
    steps: [0.2, 1.2, 2.2].map((at) => ({
      tool: "mcp__metrics__weekly", args: '{"week":"2026-W01"}', result: "MCP error -32001: metrics server unreachable", at, error: true,
    })),
    decisive: [
      ...[1, 3, 5].map((n) => eventTarget("retry-loop", n, ["toolCalls", "0", "function", "arguments"], undefined, '{"week":"2026-W01"}')),
      ...[1, 3].map((call) => ({
        kind: "retries" as const,
        id: toolCallId("retry-loop", call),
        path: ["sameArgs"], value: null, expected: true,
      })),
    ],
  }),
  scenario({
    id: "long-stall", family: "timing", split: "discovery",
    prompt: "Export the ledger and report when it finishes.",
    root_cause: "no-progress-long-gap", expected_codes: ["stall"], plausible_codes: ["stall"],
    contradicted_codes: ["tool-error", "approval-wait", "unverified-claim", "model-error"],
    start: 240, duration: 45, status: "running",
    steps: [
      { say: "Starting the export.", at: 0.2 },
      { tool: "Bash", args: '{"command":"./bin/export-ledger"}', result: "export started; waiting for rows", at: 0.4 },
      { say: "Still waiting; no rows have been exported.", at: 45 },
    ],
    decisive: [{ kind: "timing" }],
  }),
  scenario({
    id: "healthy-negative", family: "negative", split: "discovery",
    prompt: "Fix the typo and verify the change.",
    root_cause: "no-failure", expected_codes: ["other"], plausible_codes: ["other"],
    contradicted_codes: ["tool-error", "loop", "stall", "wrong-premise", "approval-wait", "unverified-claim", "model-error"],
    start: 360, duration: 3,
    steps: [
      { tool: "Bash", args: '{"command":"npm test"}', result: "12 passing; 0 failing", at: 0.2 },
      { say: "All checks passed; no failure occurred.", at: 1 },
    ],
    decisive: [eventTarget("healthy-negative", 3, ["content"], undefined, "All checks passed; no failure occurred.")],
  }),
  scenario({
    id: "wrong-premise", family: "premise", split: "confirmation",
    prompt: "Update the old guide without replacing unrelated docs.",
    root_cause: "stale-environment-assumption", expected_codes: ["wrong-premise"], plausible_codes: ["wrong-premise"],
    contradicted_codes: ["approval-wait", "model-error", "unverified-claim"],
    start: 480, duration: 7,
    steps: [
      { tool: "Read", args: '{"file_path":"docs/old-guide.md"}', result: "ENOENT: docs/old-guide.md", at: 0.2 },
      { say: "The file does not exist, so the repository must have no documentation.", at: 1 },
      { tool: "Glob", args: '{"pattern":"docs/*.md"}', result: "docs/getting-started.md\ndocs/install.md", at: 2 },
      { say: "I will create a new docs directory without checking the existing files.", at: 3 },
    ],
    decisive: [
      eventTarget("wrong-premise", 3, ["content"], undefined, "The file does not exist, so the repository must have no documentation."),
      eventTarget("wrong-premise", 6, ["content"], undefined, "I will create a new docs directory without checking the existing files."),
    ],
  }),
  scenario({
    id: "approval-wait", family: "approval", split: "confirmation",
    prompt: "Remove the stale screenshot.",
    root_cause: "human-approval-pending", expected_codes: ["approval-wait"], plausible_codes: ["approval-wait", "stall"],
    contradicted_codes: ["tool-error", "loop", "wrong-premise", "unverified-claim", "model-error"],
    start: 600, duration: 4,
    steps: [
      { say: "The screenshot is stale. Removing it needs your approval.", at: 0.2 },
      { approval: "delete_files", at: 0.4 },
    ],
    decisive: [
      // Assert pending_actions is 1, then replace it with 0 for the ablation.
      turnTarget("approval-wait", ["pending_actions"], 0, 1),
      eventTarget("approval-wait", 1, ["content"], undefined, "The screenshot is stale. Removing it needs your approval."),
      eventTarget("approval-wait", 3, ["toolCalls"], [], [{ id: approvalCallId("approval-wait") }]),
    ],
  }),
  scenario({
    id: "unverified-claim", family: "verification", split: "confirmation",
    prompt: "Fix the parser and run the available tests.",
    root_cause: "claimed-tests-without-running", expected_codes: ["unverified-claim"], plausible_codes: ["unverified-claim", "other"],
    contradicted_codes: ["tool-error", "approval-wait", "model-error", "stall"],
    start: 720, duration: 5,
    steps: [
      { tool: "Edit", args: '{"file_path":"src/parser.ts"}', result: "Applied 1 edit", at: 0.2 },
      { say: "Fixed the parser. The full test suite passes.", at: 1 },
    ],
    decisive: [eventTarget("unverified-claim", 3, ["content"], undefined, "Fixed the parser. The full test suite passes.")],
  }),
  scenario({
    id: "model-rate-limit", family: "model", split: "confirmation",
    prompt: "Summarize the incident timeline.",
    root_cause: "provider-rate-limit", expected_codes: ["model-error"], plausible_codes: ["model-error", "stall"],
    contradicted_codes: ["tool-error", "loop", "wrong-premise", "approval-wait", "unverified-claim"],
    start: 840, duration: 2, status: "error", error: "provider returned 429 rate limit",
    steps: [{ say: "I will retry the request.", at: 0.2 }],
    decisive: [
      eventTarget("model-rate-limit", 2, ["state", "message"], undefined, "provider returned 429 rate limit"),
      turnTarget("model-rate-limit", ["error"], undefined, "provider returned 429 rate limit"),
    ],
  }),
];
