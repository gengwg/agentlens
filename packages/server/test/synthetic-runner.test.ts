import assert from "node:assert/strict";
import { test } from "node:test";
import { loadFrozenCorpus } from "../src/evaluation/fixture-files.ts";
import {
  assertCompleteTurnUsage, assertEvaluationDatabasePath, COST_EPSILON, evaluationMcpConfig, evaluationPrompt, inspectInvestigatorEvents, mergeRecoveredEvents,
  planRuns, SYNTHETIC_RUN_TOKEN_ALLOWANCE, usageCost,
} from "../src/evaluation/runner-core.ts";

const { manifest } = loadFrozenCorpus("evaluation/synthetic");
const run = planRuns(manifest, "discovery")[0];
const expected = {
  session_id: manifest.scenarios.find((scenario) => scenario.id === "tool-outage")!.session_id,
  snapshot_id: run.snapshot_id,
  investigation_id: run.investigation_id,
  turn_id: "turn-current",
};
const args = {
  title: "synthetic",
  body: "Root cause: tool-server-unreachable\nConfidence: high",
  codes: [{ session_id: expected.session_id, code: "tool-error" }],
  evidence: [{ session_id: expected.session_id, snapshot_id: expected.snapshot_id, quote: "connection refused" }],
  investigation_id: expected.investigation_id,
};

function events(): any[] {
  return [
    {
      type: "model.message",
      toolCalls: [{ id: "read-1", function: { name: "mcp__agentlens-eval__get_session_trace", arguments: JSON.stringify({ session_id: expected.session_id, snapshot_id: expected.snapshot_id }) } }],
    },
    { type: "model.message", toolCalls: [{ id: "report-1", function: { name: "publish_incident_report", arguments: JSON.stringify(args) } }] },
    { type: "tool.response", toolCallId: "read-1", content: '{"session":{},"events":[]}' },
    { type: "turn.done", state: { status: "done", requiredActions: [{ type: "tool.approval_required", toolCalls: [{ id: "report-1" }] }] } },
  ];
}

test("run plan executes both full traces before ablations and pairs exact hashes", () => {
  const discovery = planRuns(manifest, "discovery");
  const confirmation = planRuns(manifest, "confirmation");
  const all = planRuns(manifest, "all");
  assert.equal(discovery.length, 20);
  assert.equal(confirmation.length, 20);
  assert.equal(all.length, 40);
  assert.ok(all.slice(0, 8).every((r) => r.arm === "full" && r.repeat === 0));
  assert.ok(all.slice(8, 16).every((r) => r.arm === "full" && r.repeat === 1));
  assert.ok(all.slice(16).every((r) => r.arm !== "full"));
  assert.deepEqual(new Set([...discovery, ...confirmation].map((r) => r.run_id)), new Set(all.map((r) => r.run_id)));
  for (const item of all) {
    const scenario = manifest.scenarios.find((s) => s.id === item.scenario_id)!;
    assert.equal(item.trace_sha256, scenario.traces[item.arm].sha256);
    if (item.arm !== "full" || item.repeat !== 0) assert.equal(item.baseline_run_id, `${item.scenario_id}/full/0`);
  }
});

test("confirmation cases are untouched by the default development split", () => {
  assert.ok(planRuns(manifest, "discovery").every((r) => manifest.scenarios.find((s) => s.id === r.scenario_id)!.split === "discovery"));
});

function errorOf(result: ReturnType<typeof inspectInvestigatorEvents>) {
  assert.ok("error" in result);
  return result.error;
}

test("report capture requires pinned reads and a pending approval, without retaining transcripts", () => {
  const result = inspectInvestigatorEvents(events(), expected);
  assert.deepEqual(result, { report: args });
  assert.deepEqual(inspectInvestigatorEvents(events(), { ...expected, turn_id: "turn-current" }), { report: args });

  const paused = events();
  const approval = paused[3].state.requiredActions[0];
  paused[3] = { type: "turn.update", state: { status: "paused" } };
  paused.splice(3, 0, { type: "tool.approval_required", turnId: "turn-current", toolCalls: approval.toolCalls });
  assert.deepEqual(inspectInvestigatorEvents(paused, expected), { report: args });

  const noApproval = events();
  noApproval[3] = { type: "turn.update", state: { status: "paused" } };
  assert.match(errorOf(inspectInvestigatorEvents(noApproval, expected)), /no bound tool\.approval_required/);

  const staleApproval = structuredClone(paused);
  staleApproval[3].turnId = "turn-current";
  assert.deepEqual(inspectInvestigatorEvents(staleApproval, { ...expected, turn_id: "turn-current" }), { report: args });
  staleApproval[3].turnId = "turn-other";
  assert.match(errorOf(inspectInvestigatorEvents(staleApproval, { ...expected, turn_id: "turn-current" })), /different turn/);

  const delta = events();
  delta[0].type = "model.message.delta";
  delta[1].type = "model.message.delta";
  delta.splice(1, 0, { type: "model.message.delta", toolCalls: [{ id: "report-1", function: { name: "publish_incident_report", arguments: "{" } }] });
  assert.deepEqual(inspectInvestigatorEvents(delta, expected), { report: args });

  const liveRead = events();
  liveRead[0].toolCalls[0].function.arguments = JSON.stringify({ session_id: expected.session_id });
  assert.match(errorOf(inspectInvestigatorEvents(liveRead, expected)), /pinned/);

  const noRead = events().slice(1);
  assert.match(errorOf(inspectInvestigatorEvents(noRead, expected)), /no pinned trace read/);

  const fleetRead = events();
  fleetRead.unshift({ type: "model.message", toolCalls: [{ id: "fleet-1", function: { name: "list_problem_sessions", arguments: "{}" } }] });
  assert.match(errorOf(inspectInvestigatorEvents(fleetRead, expected)), /not an allowed evidence source/);

  const missingResponse = events();
  missingResponse.splice(2, 1);
  assert.match(errorOf(inspectInvestigatorEvents(missingResponse, expected)), /successful response/);

  const failedResponse = events();
  failedResponse[2].content = '{"error":"snapshot read failed"}';
  assert.match(errorOf(inspectInvestigatorEvents(failedResponse, expected)), /failed or empty/);

  const ungated = events();
  ungated[3].state.requiredActions = [];
  assert.match(errorOf(inspectInvestigatorEvents(ungated, expected)), /not pending/);

  const wrongAction = events();
  wrongAction[3].state.requiredActions[0].type = "tool.response_required";
  assert.match(errorOf(inspectInvestigatorEvents(wrongAction, expected)), /tool\.approval_required/);

  const wrongStatus = events();
  wrongStatus[3].state.status = "error";
  assert.match(errorOf(inspectInvestigatorEvents(wrongStatus, expected)), /not in the done/);
});

test("report capture fails closed on malformed arguments and missing report calls", () => {
  const malformed = events();
  malformed[1].toolCalls[0].function.arguments = "not-json";
  assert.match(errorOf(inspectInvestigatorEvents(malformed, expected)), /JSON/);

  const missing = events().slice(0, 1);
  assert.match(errorOf(inspectInvestigatorEvents(missing, expected)), /expected one report/);

  const idless = events();
  delete idless[1].toolCalls[0].id;
  assert.match(errorOf(inspectInvestigatorEvents(idless, expected)), /has no id/);

  const incomplete = events();
  incomplete[1] = { type: "model.message.delta", toolCalls: [{ id: "report-1", function: { name: "publish_incident_report", arguments: "{" } }] };
  assert.match(errorOf(inspectInvestigatorEvents(incomplete, expected)), /incomplete tool call arguments/);
});

test("recovery merge completes fragments without losing live evidence", () => {
  const live = [
    { id: "message-1", type: "model.message.delta", toolCalls: [{ id: "call-1", function: { name: "publish_incident_report", arguments: "" } }] },
    { id: "live-only", type: "tool.approval_required" },
  ];
  const persisted = [{ id: "message-1", type: "model.message", toolCalls: [{ id: "call-1", function: { name: "publish_incident_report", arguments: '{"ok":true}' } }] }];
  const merged = mergeRecoveredEvents(live, persisted);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].toolCalls[0].function.arguments, '{"ok":true}');
  assert.equal(merged[1].id, "live-only");

  const richerLive = [{ id: "message-1", type: "model.message.delta", toolCalls: [{ id: "call-1", function: { name: "publish_incident_report", arguments: "longer" } }] }];
  const shorterPersisted = [{ id: "message-1", type: "model.message", toolCalls: [{ id: "call-1", function: { name: "publish_incident_report", arguments: "lon" } }] }];
  assert.equal(mergeRecoveredEvents(richerLive, shorterPersisted)[0].toolCalls[0].function.arguments, "longer");
  assert.throws(() => mergeRecoveredEvents(
    [{ id: "message-1", type: "model.message.delta", toolCalls: [{ id: "call-1", function: { name: "publish_incident_report", arguments: "abcd" } }] }],
    [{ id: "message-1", type: "model.message", toolCalls: [{ id: "call-1", function: { name: "publish_incident_report", arguments: "x" } }] }],
  ), /Divergent tool arguments/);
  assert.throws(() => mergeRecoveredEvents(
    [{ id: "message-1", type: "model.message.delta", toolCalls: [{ id: "call-1", function: { name: "publish_incident_report", arguments: "aa" } }] }],
    [{ id: "message-1", type: "model.message", toolCalls: [{ id: "call-1", function: { name: "publish_incident_report", arguments: "bb" } }] }],
  ), /Conflicting tool arguments/);
  assert.throws(() => mergeRecoveredEvents([{ id: "same", type: "turn.done" }], [{ id: "same", type: "tool.response" }]), /Conflicting event id/);
});

test("token usage pricing includes cache and rejects invalid values", () => {
  const cost = usageCost(
    { input: 1_000_000, output: 500_000, cache_read: 200_000, cache_write: 100_000 },
    { input: 2, output: 4, cache_read: 0.5, cache_write: 2 },
  );
  assert.ok(Math.abs(cost - 4.3) < 1e-12);
  assert.throws(() => usageCost(
    { input: -1, output: 0, cache_read: 0, cache_write: 0 },
    { input: 2, output: 4, cache_read: 0.5, cache_write: 2 },
  ), /non-negative/);
  assert.throws(() => usageCost({} as any, { input: 2, output: 4, cache_read: 0.5, cache_write: 2 }), /Missing/);

  assert.doesNotThrow(() => assertCompleteTurnUsage(true, true));
  assert.throws(() => assertCompleteTurnUsage(false, true), /turn\.done/);
  assert.throws(() => assertCompleteTurnUsage(true, false), /no token usage/);

  const price = { input: 0.75, output: 4.5, cache_read: 0.075, cache_write: 0 };
  const allowance = usageCost(SYNTHETIC_RUN_TOKEN_ALLOWANCE, price);
  assert.ok(Math.abs(allowance - 0.12) < COST_EPSILON);
  let total = 0;
  for (let i = 0; i < 20; i++) total += allowance;
  assert.ok(Math.abs(total - 2.4) < COST_EPSILON, "decimal equality must not exceed the approved ceiling");
});

test("evaluation database path rejects normal names and configured DB collisions", () => {
  assert.doesNotThrow(() => assertEvaluationDatabasePath("/tmp/eval/synthetic.db", "/tmp/real/agentlens.db"));
  assert.throws(() => assertEvaluationDatabasePath("/tmp/eval/agentlens.db"), /synthetic\.db/);
  assert.throws(() => assertEvaluationDatabasePath("/tmp/eval/synthetic.db", "/tmp/eval/synthetic.db"), /must differ/);
});

test("evaluation MCP allowlist excludes fleet evidence and keeps publication approval-gated", () => {
  const config = evaluationMcpConfig("agentlens-eval");
  assert.deepEqual(config.enableTools, ["get_session_trace", "export_trace_json", "publish_incident_report"]);
  assert.deepEqual(config.requireApprovalForTools, ["publish_incident_report"]);
  assert.ok(!config.enableTools.includes("list_problem_sessions"));
});

test("evaluation prompt fixes labels and report-only behavior without changing the base investigation", () => {
  const prompt = evaluationPrompt(manifest, "BASE PROMPT");
  assert.ok(prompt.startsWith("BASE PROMPT\n"));
  assert.match(prompt, /Root cause: <id>/);
  assert.match(prompt, /must remain pending/);
  assert.match(prompt, /no-failure/);
  for (const root of manifest.root_causes) assert.ok(prompt.includes(root));
});
