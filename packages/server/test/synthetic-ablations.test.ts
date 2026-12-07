import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAblation, type SyntheticTrace, type TraceTarget } from "../src/evaluation/ablations.ts";
import { evidenceTexts, quoteInTrace } from "../src/trace-evidence.ts";

function trace(): SyntheticTrace {
  return {
    session: { id: "synthetic:one", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:10:00.000Z" },
    turns: [{ id: "t1", created_at: "2026-01-01T00:00:00.000Z", completed_at: "2026-01-01T00:10:00.000Z", status: "error", error: "lookup failed", pending_actions: 0 }],
    events: [
      {
        id: "e1",
        turn_id: "t1",
        thread_id: null,
        type: "model.message",
        created_at: "2026-01-01T00:01:00.000Z",
        raw: { content: "", toolCalls: [{ id: "c1", function: { name: "lookup", arguments: '{"id":42}' } }] },
      },
      {
        id: "e2",
        turn_id: "t1",
        thread_id: null,
        type: "tool.response",
        created_at: "2026-01-01T00:02:00.000Z",
        raw: { content: "connection refused", toolCallId: "c1", error: true },
      },
    ],
    retries: [{ failedCallId: "c1", retryCallId: "c2", gapSeconds: 12, sameArgs: true }],
  };
}

test("full ablation is an unchanged deep copy", () => {
  const original = trace();
  const full = applyAblation(original, "full", []);
  assert.deepEqual(full, original);
  assert.notEqual(full, original);
  assert.notEqual(full.events[0].raw, original.events[0].raw);
});

test("tool-output ablation redacts content but preserves calls, errors, ids and event count", () => {
  const original = trace();
  const ablated = applyAblation(original, "tool-output-removed", []);
  assert.equal(ablated.events.length, original.events.length);
  assert.deepEqual(ablated.events[0], original.events[0]);
  assert.equal(ablated.events[1].id, "e2");
  assert.equal(ablated.events[1].raw.content, "[REDACTED:tool-output]");
  assert.equal(ablated.events[1].raw.error, true);
  assert.equal(ablated.events[1].raw.toolCallId, "c1");
  assert.equal(original.events[1].raw.content, "connection refused");
});

test("timing ablation uses null placeholders without reordering or dropping events", () => {
  const ablated = applyAblation(trace(), "timing-removed", []);
  assert.equal(ablated.session.created_at, null);
  assert.equal(ablated.session.updated_at, null);
  assert.equal(ablated.turns[0].created_at, null);
  assert.equal(ablated.turns[0].completed_at, null);
  assert.deepEqual(ablated.events.map((e) => e.id), ["e1", "e2"]);
  assert.ok(ablated.events.every((e) => e.created_at === null));
  assert.equal(ablated.retries[0].gapSeconds, null);
  assert.equal(ablated.turns[0].status, "error");
});

test("decisive ablation updates only declared event and turn paths", () => {
  const ablated = applyAblation(trace(), "decisive-evidence-removed", [
    { kind: "event-raw", id: "e2", path: ["content"] },
    { kind: "turn", id: "t1", path: ["error"] },
  ]);
  assert.equal(ablated.events[1].raw.content, "[REDACTED:decisive-evidence:e2]");
  assert.equal(ablated.turns[0].error, "[REDACTED:decisive-evidence:t1]");
  assert.equal(ablated.events[1].raw.error, true);
  assert.deepEqual(ablated.events[0], trace().events[0]);
});

test("decisive ablation supports explicit structural placeholders and timing targets", () => {
  const ablated = applyAblation(trace(), "decisive-evidence-removed", [
    { kind: "turn", id: "t1", path: ["pending_actions"], value: 0 },
    { kind: "timing" },
  ]);
  assert.equal(ablated.turns[0].pending_actions, 0);
  assert.equal(ablated.events[0].created_at, null);

  const withRetries = trace();
  withRetries.retries.push({ failedCallId: "c3", retryCallId: "c4", gapSeconds: 20, sameArgs: true });
  const retries = applyAblation(withRetries, "decisive-evidence-removed", [{ kind: "retries", id: "c1", path: ["sameArgs"], value: null }]);
  assert.equal(retries.retries[0].sameArgs, null);
  assert.equal(retries.retries[0].gapSeconds, 12);
  assert.equal(retries.retries[1].sameArgs, true, "an unrelated retry stays intact");
});

test("ablations fail closed on missing ids, paths and unsafe path segments", () => {
  const targets: TraceTarget[] = [
    { kind: "event-raw", id: "missing", path: ["content"] },
    { kind: "event-raw", id: "e2", path: ["missing"] },
    { kind: "turn", id: "missing", path: ["error"] },
    { kind: "event-raw", id: "e2", path: ["__proto__", "polluted"] },
    { kind: "event-raw", id: "e2", path: ["content"], expected: "a different event" },
    { kind: "event-raw", id: "e2", path: ["content"], value: () => "not JSON" },
  ];
  for (const target of targets) {
    assert.throws(() => applyAblation(trace(), "decisive-evidence-removed", [target]));
  }
});

test("evidence normalization handles non-JSON raw values without throwing", () => {
  const events = [{ raw: undefined }, { raw: { content: "usable evidence" } }];
  assert.deepEqual(evidenceTexts(events), ["", '{"content":"usable evidence"}']);
  assert.equal(quoteInTrace(events, "usable evidence"), true);
  assert.equal(quoteInTrace([{ raw: undefined }], "usable evidence"), false);
  const circular: any = {};
  circular.self = circular;
  assert.deepEqual(evidenceTexts([{ raw: circular }, { raw: 1n }]), ["", ""]);
});
