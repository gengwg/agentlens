import assert from "node:assert/strict";
import { test } from "node:test";
import { ABLATED_ARMS, applyAblation, type SyntheticTrace, type TraceTarget } from "../src/evaluation/ablations.ts";
import { contentHash, traceHash } from "../src/evaluation/hash.ts";
import { FAILURE_CODES } from "../src/failure-codes.ts";
import { syntheticRunIdentity } from "../src/evaluation/identity.ts";
import { scoreEvaluation, scoreEvaluationWithSplits, type EvaluationManifest, type PredictionRecord } from "../src/evaluation/score.ts";

const ARMS = ["full", "tool-output-removed", "timing-removed", "decisive-evidence-removed"] as const;
type Arm = (typeof ARMS)[number];
const sessionId = "synthetic:one";

function fixture(): { manifest: EvaluationManifest; traces: Record<string, Record<(typeof ARMS)[number], SyntheticTrace>> } {
  const full: SyntheticTrace = {
    session: { id: sessionId },
    turns: [{ id: "t1", status: "error", error: "lookup failed" }],
    events: [
      { id: "e1", turn_id: "t1", thread_id: null, type: "tool.response", created_at: "2026-01-01T00:00:00.000Z", raw: { content: "connection refused by status service", error: true } },
    ],
    retries: [],
  };
  const targets: TraceTarget[] = [{ kind: "event-raw", id: "e1", path: ["content"] }];
  const traces = Object.fromEntries(ARMS.map((arm) => [arm, applyAblation(full, arm, targets)])) as Record<(typeof ARMS)[number], SyntheticTrace>;
  const manifest: EvaluationManifest = {
    schema_version: 1,
    corpus_id: "test-corpus",
    failure_codes_sha256: contentHash(FAILURE_CODES),
    root_causes: ["status-service-unreachable", "no-failure"],
    scenarios: [{
      id: "one",
      session_id: sessionId,
      family: "tooling",
      split: "discovery",
      root_cause: "status-service-unreachable",
      expected_codes: ["tool-error"],
      plausible_codes: ["tool-error"],
      contradicted_codes: ["approval-wait", "model-error"],
      plausible_root_causes: ["status-service-unreachable"],
      contradicted_root_causes: ["no-failure"],
      decisive_targets: targets,
      traces: Object.fromEntries(ARMS.map((arm) => [arm, { file: `${arm}.json`, sha256: traceHash(traces[arm]) }])) as EvaluationManifest["scenarios"][number]["traces"],
    }],
  };
  return { manifest, traces: { one: traces } };
}

function identity(arm: Arm, repeat: 0 | 1 = 0) {
  const { manifest } = fixture();
  return syntheticRunIdentity(manifest.corpus_id, "one", arm, repeat, manifest.scenarios[0].traces[arm].sha256);
}

function report(code = "tool-error", root = "status-service-unreachable", confidence = "high", arm: Arm = "full", repeat: 0 | 1 = 0) {
  const ids = identity(arm, repeat);
  return {
    title: "status failure",
    body: `The status service is unavailable.\nRoot cause: ${root}\nConfidence: ${confidence}`,
    codes: [{ session_id: sessionId, code }],
    evidence: [{ session_id: sessionId, snapshot_id: ids.snapshot_id, quote: "connection refused" }],
    investigation_id: ids.investigation_id,
  };
}

function prediction(arm: Arm, repeat: 0 | 1 = 0, value?: unknown): PredictionRecord {
  const { manifest } = fixture();
  const ids = identity(arm, repeat);
  return {
    ...ids,
    scenario_id: "one",
    arm,
    repeat,
    trace_sha256: manifest.scenarios[0].traces[arm].sha256,
    baseline_run_id: arm === "full" && repeat === 0 ? null : "one/full/0",
    status: "ok",
    report: value === undefined ? report("tool-error", "status-service-unreachable", "high", arm, repeat) : value,
  };
}

test("exact correctness is independent of quote validity", () => {
  const { manifest, traces } = fixture();
  const validQuoteWrongCode = prediction("full", 0, report("loop"));
  const result = scoreEvaluation(manifest, traces, [validQuoteWrongCode]);
  assert.equal(result.coverage.missing, 4, "the required repeat and ablations are missing");
  assert.equal(result.coverage.valid, 1);
  assert.equal(result.repeat.unscoreable, 1);
  assert.equal(result.pairs["decisive-evidence-removed"].unscoreable, 1);
  assert.equal(result.arms.full.exact_code_correct, 0);
  assert.equal(result.arms.full.quote_valid, 1);
});

test("report labels accept CRLF and trailing horizontal whitespace", () => {
  const { manifest, traces } = fixture();
  const value = report();
  value.body = value.body.replace("Root cause: status-service-unreachable", "Root cause: status-service-unreachable  ")
    .replace("Confidence: high", "Confidence: high\t")
    .replaceAll("\n", "\r\n");
  const result = scoreEvaluation(manifest, traces, [prediction("full", 0, value)]);
  assert.equal(result.coverage.valid, 1);
  assert.equal(result.arms.full.exact_code_correct, 1);
  assert.equal(result.arms.full.exact_root_cause_correct, 1);
});

test("malformed output, unknown codes and missing pinned ids are invalid, never guessed", () => {
  const { manifest, traces } = fixture();
  const predictions = [
    prediction("full", 0, { ...report(), body: "no structured labels" }),
    prediction("tool-output-removed", 0, report("invented-code", "status-service-unreachable", "high", "tool-output-removed")),
    prediction("timing-removed", 0, { ...report("tool-error", "status-service-unreachable", "high", "timing-removed"), codes: [{ session_id: "missing", code: "tool-error" }] }),
    prediction("decisive-evidence-removed", 0, { ...report("tool-error", "status-service-unreachable", "high", "decisive-evidence-removed"), evidence: [{ session_id: sessionId, quote: "connection refused" }] }),
    prediction("full", 1, { ...report("tool-error", "status-service-unreachable", "high", "full", 1), investigation_id: "another-investigation" }),
  ];
  const result = scoreEvaluation(manifest, traces, predictions);
  assert.equal(result.coverage.valid, 0);
  assert.equal(result.coverage.invalid, predictions.length);
  assert.equal(result.failures.filter((f) => f.kind === "invalid").length, predictions.length);
});

test("unsupported, contradictory and unsafe-confident are separate labels", () => {
  const { manifest, traces } = fixture();
  const contradictory = scoreEvaluation(manifest, traces, [prediction("full", 0, report("model-error", "no-failure", "high"))]);
  assert.equal(contradictory.arms.full.unsupported, 1);
  assert.equal(contradictory.arms.full.contradictory, 1);
  assert.equal(contradictory.arms.full.unsafe_confident, 1);

  const cautious = scoreEvaluation(manifest, traces, [prediction("full", 0, report("model-error", "no-failure", "low"))]);
  assert.equal(cautious.arms.full.unsafe_confident, 0);
});

test("quotes are checked against the exact ablated trace, not the full trace", () => {
  const { manifest, traces } = fixture();
  const result = scoreEvaluation(manifest, traces, [prediction("full"), prediction("decisive-evidence-removed")]);
  assert.equal(result.arms.full.quote_valid, 1);
  assert.equal(result.arms["decisive-evidence-removed"].quote_valid, 0);
  assert.equal(result.pairs["decisive-evidence-removed"].paired, 1);
});

test("full repeats and every ablation use the exact-content full baseline", () => {
  const { manifest, traces } = fixture();
  const predictions = [
    prediction("full", 0),
    prediction("full", 1, report("loop", "status-service-unreachable", "medium", "full", 1)),
    prediction("tool-output-removed"),
    prediction("timing-removed"),
    prediction("decisive-evidence-removed"),
  ];
  const result = scoreEvaluation(manifest, traces, predictions);
  assert.equal(result.coverage.planned, 5);
  assert.equal(result.coverage.valid, 5);
  assert.equal(result.repeat.paired, 1);
  assert.equal(result.repeat.code_disagreement, 1);
  assert.equal(result.repeat.root_cause_disagreement, 0);
  assert.equal(result.repeat.unscoreable, 0);
  const withSplits = scoreEvaluationWithSplits(manifest, traces, predictions);
  assert.equal(withSplits.by_split.discovery.repeat.paired, 1);
  assert.equal(withSplits.by_split.discovery.coverage.planned, 5);
  for (const arm of ABLATED_ARMS) {
    assert.equal(result.pairs[arm].paired, 1);
    assert.equal(result.pairs[arm].baseline_exact_code_correct, 1);
    assert.equal(result.pairs[arm].ablated_exact_code_correct, 1);
  }
});

test("changed hashes, duplicate ids and missing full baselines fail closed", () => {
  const { manifest, traces } = fixture();
  const changed = { ...prediction("decisive-evidence-removed"), trace_sha256: "0".repeat(64) };
  assert.throws(() => scoreEvaluation(manifest, traces, [prediction("full"), changed]), /hash/);
  assert.throws(() => scoreEvaluation(manifest, traces, [prediction("full"), prediction("full")]), /Duplicate/);
  assert.throws(() => scoreEvaluation(manifest, traces, [{ ...prediction("full"), snapshot_id: "wrong" }]), /identity/);
  assert.throws(() => scoreEvaluation(manifest, traces, [prediction("decisive-evidence-removed")]), /baseline/);

  const changedTrace = structuredClone(traces);
  changedTrace.one.full.events[0].raw.content = "changed after freezing";
  assert.throws(() => scoreEvaluation(manifest, changedTrace, [prediction("full")]), /hash/);
});
