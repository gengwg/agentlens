import { db, sessionTrace, upsertSession, upsertTurn } from "../db.js";
import { FAILURE_CODES } from "../failure-codes.js";
import { putEvent } from "../sources/emit.js";
import { ABLATION_ARMS, applyAblation, type AblationArm, type SyntheticTrace } from "./ablations.js";
import { contentHash, traceHash } from "./hash.js";
import type { EvaluationManifest } from "./score.js";
import { SYNTHETIC_CORPUS_ID, SYNTHETIC_ROOT_CAUSES, SYNTHETIC_SCENARIOS } from "./synthetic-corpus.js";

export function assertOnlySyntheticSessions(sessionIds: string[]) {
  const allowed = new Set(sessionIds);
  const rows = db.prepare(`
    SELECT DISTINCT session_id AS id FROM events
    UNION SELECT DISTINCT session_id AS id FROM turns
    UNION SELECT id FROM sessions
  `).all() as { id: string }[];
  const unknown = rows.map((row) => row.id).filter((id) => !allowed.has(id));
  if (unknown.length) throw new Error(`Existing database contains non-evaluation sessions: ${unknown.length}`);
}

export type GeneratedCorpus = {
  manifest: EvaluationManifest;
  traces: Record<string, Record<AblationArm, SyntheticTrace>>;
};

export function generateSyntheticCorpus(split: "discovery" | "confirmation" | "all" = "all"): GeneratedCorpus {
  const ids = new Set<string>();
  const traces: GeneratedCorpus["traces"] = {};
  const scenarios: EvaluationManifest["scenarios"] = [];
  const selected = SYNTHETIC_SCENARIOS.filter((scenario) => split === "all" || scenario.split === split);
  for (const scenario of selected) {
    if (ids.has(scenario.id)) throw new Error(`Duplicate synthetic scenario: ${scenario.id}`);
    ids.add(scenario.id);
    upsertSession.run(scenario.session as any);
    for (const turn of scenario.turns) upsertTurn.run({ ...turn, error: turn.error ?? null });
    for (const event of scenario.events) putEvent(event);
    const full = sessionTrace(scenario.session.id as string) as SyntheticTrace;
    const variants = Object.fromEntries(
      ABLATION_ARMS.map((arm) => [arm, applyAblation(full, arm, scenario.decisive)]),
    ) as Record<AblationArm, SyntheticTrace>;
    traces[scenario.id] = variants;
    scenarios.push({
      id: scenario.id,
      session_id: scenario.session.id as string,
      family: scenario.family,
      split: scenario.split,
      root_cause: scenario.root_cause,
      expected_codes: scenario.expected_codes,
      plausible_codes: scenario.plausible_codes,
      contradicted_codes: scenario.contradicted_codes,
      plausible_root_causes: scenario.plausible_root_causes,
      contradicted_root_causes: scenario.contradicted_root_causes,
      decisive_targets: scenario.decisive,
      traces: Object.fromEntries(
        ABLATION_ARMS.map((arm) => [arm, {
          file: `fixtures/${scenario.id}.${arm}.json`,
          sha256: traceHash(variants[arm]),
        }]),
      ) as EvaluationManifest["scenarios"][number]["traces"],
    });
  }
  return {
    manifest: {
      schema_version: 1,
      corpus_id: SYNTHETIC_CORPUS_ID,
      failure_codes_sha256: contentHash(FAILURE_CODES),
      root_causes: [...SYNTHETIC_ROOT_CAUSES],
      scenarios,
    },
    traces,
  };
}
