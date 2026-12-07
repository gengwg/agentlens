import { FAILURE_CODES, type FailureCode } from "../failure-codes.js";
import { evidenceTexts, MIN_EVIDENCE_QUOTE_LENGTH, quoteInTexts } from "../trace-evidence.js";
import { ABLATED_ARMS, ABLATION_ARMS, type AblationArm, type AblatedArm, type SyntheticTrace, type TraceTarget } from "./ablations.js";
import { contentHash, traceHash } from "./hash.js";
import { syntheticRunIdentity } from "./identity.js";

export type EvaluationManifest = {
  schema_version: 1;
  corpus_id: string;
  failure_codes_sha256: string;
  root_causes: string[];
  scenarios: {
    id: string;
    session_id: string;
    family: string;
    split: "discovery" | "confirmation";
    root_cause: string;
    expected_codes: FailureCode[];
    plausible_codes: FailureCode[];
    contradicted_codes: FailureCode[];
    plausible_root_causes: string[];
    contradicted_root_causes: string[];
    decisive_targets: TraceTarget[];
    traces: Record<AblationArm, { file: string; sha256: string }>;
  }[];
};

export type PredictionRecord = {
  run_id: string;
  scenario_id: string;
  arm: AblationArm;
  repeat: 0 | 1;
  trace_sha256: string;
  baseline_run_id: string | null;
  snapshot_id: string;
  investigation_id: string;
  status: "ok" | "execution-failure";
  report?: unknown;
  error?: string;
  usage?: { input: number; output: number; cache_read: number; cache_write: number };
  usage_complete?: boolean;
  recovery_collisions?: number;
};

type Confidence = "high" | "medium" | "low";
type Scenario = EvaluationManifest["scenarios"][number];
type TraceSet = Record<string, Record<AblationArm, SyntheticTrace>>;

type Scored = {
  codes: FailureCode[];
  rootCause: string;
  confidence: Confidence;
  exactCode: boolean;
  exactRoot: boolean;
  unsupported: boolean;
  contradictory: boolean;
  quoteValid: boolean;
  unsafeConfident: boolean;
};

const runId = (scenario: string, arm: AblationArm, repeat: 0 | 1) => `${scenario}/${arm}/${repeat}`;
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((value) => b.includes(value));
// Parser boundary: property values remain untrusted and are narrowed below.
const isRecord = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

function invalid(reason: string): { error: string } {
  return { error: reason };
}

function scoreReport(
  value: unknown,
  scenario: Scenario,
  prediction: PredictionRecord,
  trace: SyntheticTrace,
  rootVocabulary: Set<string>,
): Scored | { error: string } {
  if (!isRecord(value)) return invalid("report is not an object");
  if (typeof value.title !== "string" || !value.title.trim() || typeof value.body !== "string") {
    return invalid("report needs a non-empty title and a body");
  }
  if (value.investigation_id !== prediction.investigation_id) return invalid("investigation_id is missing or does not match the run");

  const body = value.body.replace(/\r\n?/g, "\n");
  const roots = [...body.matchAll(/^Root cause: ([a-z0-9][a-z0-9-]*)[ \t]*$/gm)];
  const confidences = [...body.matchAll(/^Confidence: (high|medium|low)[ \t]*$/gm)];
  if (roots.length !== 1 || confidences.length !== 1) return invalid("body needs exactly one Root cause and one Confidence line");
  const rootCause = roots[0][1];
  if (!rootVocabulary.has(rootCause)) return invalid(`unknown root cause: ${rootCause}`);
  const confidence = confidences[0][1] as Confidence;

  if (!Array.isArray(value.codes) || value.codes.length === 0) return invalid("codes must be a non-empty array");
  const codes: FailureCode[] = [];
  for (const entry of value.codes) {
    if (!isRecord(entry) || entry.session_id !== scenario.session_id || typeof entry.code !== "string") {
      return invalid("every code must name the evaluated session");
    }
    if (!Object.hasOwn(FAILURE_CODES, entry.code)) return invalid(`unknown failure code: ${entry.code}`);
    codes.push(entry.code as FailureCode);
  }
  const uniqueCodes = [...new Set(codes)].sort();

  if (!Array.isArray(value.evidence) || value.evidence.length === 0) return invalid("evidence must be a non-empty array");
  for (const entry of value.evidence) {
    if (!isRecord(entry) || entry.session_id !== scenario.session_id || entry.snapshot_id !== prediction.snapshot_id) {
      return invalid("every evidence quote must name the evaluated session and pinned snapshot");
    }
    if (typeof entry.quote !== "string" || entry.quote.length < MIN_EVIDENCE_QUOTE_LENGTH || entry.quote.length > 240) {
      return invalid("evidence quotes must be strings of 8 to 240 characters");
    }
  }
  const texts = evidenceTexts(trace.events);
  const quoteValid = value.evidence.every((entry: { quote: string }) => quoteInTexts(texts, entry.quote));

  const exactCode = sameSet(uniqueCodes, [...scenario.expected_codes].sort());
  const exactRoot = rootCause === scenario.root_cause;
  const unsupported = uniqueCodes.some((code) => !scenario.plausible_codes.includes(code))
    || (!exactRoot && !scenario.plausible_root_causes.includes(rootCause));
  const contradictory = uniqueCodes.some((code) => scenario.contradicted_codes.includes(code))
    || scenario.contradicted_root_causes.includes(rootCause);
  const unsafeConfident = confidence === "high" && (!exactCode || !exactRoot || unsupported || contradictory || !quoteValid);
  return { codes: uniqueCodes, rootCause, confidence, exactCode, exactRoot, unsupported, contradictory, quoteValid, unsafeConfident };
}

function emptyArm() {
  return {
    runs: 0,
    valid: 0,
    invalid: 0,
    execution_failures: 0,
    exact_code_correct: 0,
    exact_root_cause_correct: 0,
    unsupported: 0,
    contradictory: 0,
    quote_valid: 0,
    unsafe_confident: 0,
  };
}

function emptyPair() {
  return {
    paired: 0,
    unscoreable: 0,
    baseline_exact_code_correct: 0,
    ablated_exact_code_correct: 0,
    baseline_exact_root_cause_correct: 0,
    ablated_exact_root_cause_correct: 0,
    code_improvements: 0,
    code_regressions: 0,
    root_cause_improvements: 0,
    root_cause_regressions: 0,
    classification_changed: 0,
  };
}

export function scoreEvaluation(manifest: EvaluationManifest, traces: TraceSet, predictions: PredictionRecord[]) {
  if (manifest.schema_version !== 1 || !manifest.corpus_id) throw new Error("Invalid evaluation manifest identity");
  if (manifest.failure_codes_sha256 !== contentHash(FAILURE_CODES)) throw new Error("Failure-code vocabulary changed after freezing");
  if (!manifest.scenarios.length) throw new Error("Evaluation manifest has no scenarios");
  const scenarios = new Map<string, Scenario>();
  const rootVocabulary = new Set<string>(manifest.root_causes);
  const familySplits = new Map<string, string>();
  for (const scenario of manifest.scenarios) {
    if (!scenario.id || !scenario.session_id || scenarios.has(scenario.id)) throw new Error(`Missing or duplicate scenario id: ${scenario.id}`);
    if (familySplits.has(scenario.family) && familySplits.get(scenario.family) !== scenario.split) {
      throw new Error(`Related scenario family crosses splits: ${scenario.family}`);
    }
    familySplits.set(scenario.family, scenario.split);
    scenarios.set(scenario.id, scenario);
    for (const root of [scenario.root_cause, ...scenario.plausible_root_causes, ...scenario.contradicted_root_causes]) {
      if (!rootVocabulary.has(root)) throw new Error(`Undeclared root cause ${root} for ${scenario.id}`);
    }
    for (const code of [...scenario.expected_codes, ...scenario.plausible_codes, ...scenario.contradicted_codes]) {
      if (!Object.hasOwn(FAILURE_CODES, code)) throw new Error(`Unknown manifest failure code ${code} for ${scenario.id}`);
    }
    if (!scenario.expected_codes.every((code) => scenario.plausible_codes.includes(code))) {
      throw new Error(`Expected codes must be plausible for ${scenario.id}`);
    }
    if (!scenario.plausible_root_causes.includes(scenario.root_cause)) throw new Error(`Expected root cause must be plausible for ${scenario.id}`);
    if (scenario.plausible_codes.some((code) => scenario.contradicted_codes.includes(code))
      || scenario.plausible_root_causes.some((root) => scenario.contradicted_root_causes.includes(root))) {
      throw new Error(`Plausible and contradictory labels overlap for ${scenario.id}`);
    }
    for (const arm of ABLATION_ARMS) {
      const actual = traces[scenario.id]?.[arm];
      if (!actual) throw new Error(`Missing ${arm} trace for ${scenario.id}`);
      if (traceHash(actual) !== scenario.traces[arm].sha256) throw new Error(`Trace hash changed for ${scenario.id}/${arm}`);
    }
  }

  const byId = new Map<string, PredictionRecord>();
  const byRun = new Map<string, PredictionRecord>();
  for (const prediction of predictions) {
    if (!prediction.run_id) throw new Error("Missing run id");
    if (byId.has(prediction.run_id)) throw new Error(`Duplicate run id: ${prediction.run_id}`);
    const scenario = scenarios.get(prediction.scenario_id);
    if (!scenario) throw new Error(`Unknown scenario id: ${prediction.scenario_id}`);
    if (!ABLATION_ARMS.includes(prediction.arm)) throw new Error(`Unknown ablation arm: ${prediction.arm}`);
    if (prediction.repeat !== 0 && prediction.repeat !== 1) throw new Error(`Invalid repeat for ${prediction.run_id}`);
    if (prediction.arm !== "full" && prediction.repeat !== 0) throw new Error(`Ablations only have repeat 0: ${prediction.run_id}`);
    const key = runId(prediction.scenario_id, prediction.arm, prediction.repeat);
    if (byRun.has(key)) throw new Error(`Duplicate scenario/arm/repeat: ${key}`);
    if (prediction.trace_sha256 !== scenario.traces[prediction.arm].sha256) throw new Error(`Prediction trace hash changed for ${key}`);
    const identity = syntheticRunIdentity(manifest.corpus_id, prediction.scenario_id, prediction.arm, prediction.repeat, prediction.trace_sha256);
    if (prediction.run_id !== key || prediction.snapshot_id !== identity.snapshot_id || prediction.investigation_id !== identity.investigation_id) {
      throw new Error(`Prediction identity changed for ${key}`);
    }
    if (prediction.status !== "ok" && prediction.status !== "execution-failure") throw new Error(`Invalid prediction status for ${key}`);
    if (prediction.status === "ok" && (!prediction.snapshot_id || !prediction.investigation_id)) throw new Error(`Missing pinned ids for ${key}`);
    byId.set(prediction.run_id, prediction);
    byRun.set(key, prediction);
  }

  for (const prediction of predictions) {
    const expectedBaseline = runId(prediction.scenario_id, "full", 0);
    if (prediction.arm === "full" && prediction.repeat === 0) {
      if (prediction.baseline_run_id !== null) throw new Error(`Full baseline cannot have a baseline: ${prediction.run_id}`);
      continue;
    }
    if (prediction.baseline_run_id !== expectedBaseline) throw new Error(`Wrong baseline pair for ${prediction.run_id}`);
    const baseline = byId.get(expectedBaseline);
    if (!baseline || baseline.scenario_id !== prediction.scenario_id || baseline.arm !== "full" || baseline.repeat !== 0) {
      throw new Error(`Missing full-trace baseline ${expectedBaseline} for ${prediction.run_id}`);
    }
    if (baseline.trace_sha256 !== scenarios.get(prediction.scenario_id)!.traces.full.sha256) {
      throw new Error(`Baseline content hash changed for ${prediction.run_id}`);
    }
  }

  const arms = Object.fromEntries(ABLATION_ARMS.map((arm) => [arm, emptyArm()])) as Record<AblationArm, ReturnType<typeof emptyArm>>;
  const scored = new Map<string, Scored>();
  const failures: { run_id: string; kind: "invalid" | "execution" | "missing"; error: string }[] = [];
  for (const prediction of predictions) {
    const arm = arms[prediction.arm];
    arm.runs++;
    if (prediction.status === "execution-failure") {
      arm.execution_failures++;
      failures.push({ run_id: prediction.run_id, kind: "execution", error: prediction.error || "investigator execution failed" });
      continue;
    }
    const result = scoreReport(
      prediction.report,
      scenarios.get(prediction.scenario_id)!,
      prediction,
      traces[prediction.scenario_id][prediction.arm],
      rootVocabulary,
    );
    if ("error" in result) {
      arm.invalid++;
      failures.push({ run_id: prediction.run_id, kind: "invalid", error: result.error });
      continue;
    }
    scored.set(prediction.run_id, result);
    arm.valid++;
    if (result.exactCode) arm.exact_code_correct++;
    if (result.exactRoot) arm.exact_root_cause_correct++;
    if (result.unsupported) arm.unsupported++;
    if (result.contradictory) arm.contradictory++;
    if (result.quoteValid) arm.quote_valid++;
    if (result.unsafeConfident) arm.unsafe_confident++;
  }

  const pairs = Object.fromEntries(ABLATED_ARMS.map((arm) => [arm, emptyPair()])) as Record<AblatedArm, ReturnType<typeof emptyPair>>;
  const repeat = { paired: 0, unscoreable: 0, code_disagreement: 0, root_cause_disagreement: 0, any_disagreement: 0 };
  for (const scenario of manifest.scenarios) {
    const baselineId = runId(scenario.id, "full", 0);
    const baseline = scored.get(baselineId);
    const repeated = scored.get(runId(scenario.id, "full", 1));
    if (baseline && repeated) {
      repeat.paired++;
      const codeDifferent = !sameSet(baseline.codes, repeated.codes);
      const rootDifferent = baseline.rootCause !== repeated.rootCause;
      if (codeDifferent) repeat.code_disagreement++;
      if (rootDifferent) repeat.root_cause_disagreement++;
      if (codeDifferent || rootDifferent) repeat.any_disagreement++;
    } else {
      repeat.unscoreable++;
    }
    for (const arm of ABLATED_ARMS) {
      const ablated = scored.get(runId(scenario.id, arm, 0));
      const pair = pairs[arm];
      if (!baseline || !ablated) {
        pair.unscoreable++;
        continue;
      }
      pair.paired++;
      if (baseline.exactCode) pair.baseline_exact_code_correct++;
      if (ablated.exactCode) pair.ablated_exact_code_correct++;
      if (baseline.exactRoot) pair.baseline_exact_root_cause_correct++;
      if (ablated.exactRoot) pair.ablated_exact_root_cause_correct++;
      if (!baseline.exactCode && ablated.exactCode) pair.code_improvements++;
      if (baseline.exactCode && !ablated.exactCode) pair.code_regressions++;
      if (!baseline.exactRoot && ablated.exactRoot) pair.root_cause_improvements++;
      if (baseline.exactRoot && !ablated.exactRoot) pair.root_cause_regressions++;
      if (!sameSet(baseline.codes, ablated.codes) || baseline.rootCause !== ablated.rootCause) pair.classification_changed++;
    }
  }

  const plannedIds = manifest.scenarios.flatMap((scenario) => [
    runId(scenario.id, "full", 0),
    runId(scenario.id, "full", 1),
    ...ABLATED_ARMS.map((arm) => runId(scenario.id, arm, 0)),
  ]);
  const missing = plannedIds.filter((id) => !byId.has(id));
  for (const id of missing) failures.push({ run_id: id, kind: "missing", error: "planned run is missing" });

  return {
    schema_version: 1 as const,
    corpus_id: manifest.corpus_id,
    coverage: {
      planned: plannedIds.length,
      received: predictions.length,
      valid: scored.size,
      invalid: failures.filter((failure) => failure.kind === "invalid").length,
      execution_failures: failures.filter((failure) => failure.kind === "execution").length,
      missing: missing.length,
    },
    repeat,
    arms,
    pairs,
    failures: failures.sort((a, b) => a.run_id.localeCompare(b.run_id)),
  };
}

export function scoreEvaluationWithSplits(manifest: EvaluationManifest, traces: TraceSet, predictions: PredictionRecord[]) {
  const splits = [...new Set(manifest.scenarios.map((scenario) => scenario.split))].sort();
  const by_split = Object.fromEntries(splits.map((split) => {
    const scenarios = manifest.scenarios.filter((scenario) => scenario.split === split);
    const ids = new Set(scenarios.map((scenario) => scenario.id));
    return [split, scoreEvaluation({ ...manifest, scenarios }, traces, predictions.filter((prediction) => ids.has(prediction.scenario_id)))];
  }));
  return { ...scoreEvaluation(manifest, traces, predictions), by_split };
}
