import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ABLATION_ARMS, type AblationArm, type SyntheticTrace } from "./ablations.js";
import { canonicalJson, traceHash } from "./hash.js";
import type { EvaluationManifest } from "./score.js";
import type { GeneratedCorpus } from "./corpus-store.js";

export type FrozenCorpus = GeneratedCorpus;

export const writeJsonFile = (path: string, value: unknown) => writeFileSync(path, `${canonicalJson(value)}\n`);
export const readJsonFile = (path: string) => JSON.parse(readFileSync(path, "utf8")) as unknown;

export function writeFrozenCorpus(directory: string, corpus: GeneratedCorpus) {
  mkdirSync(join(directory, "fixtures"), { recursive: true });
  for (const scenario of corpus.manifest.scenarios) {
    for (const arm of ABLATION_ARMS) {
      writeJsonFile(join(directory, scenario.traces[arm].file), corpus.traces[scenario.id][arm]);
    }
  }
  writeJsonFile(join(directory, "manifest.json"), corpus.manifest);
}

export function loadFrozenCorpus(directory: string): FrozenCorpus {
  const manifest = readJsonFile(join(directory, "manifest.json")) as EvaluationManifest;
  if (manifest.schema_version !== 1 || !manifest.corpus_id || !Array.isArray(manifest.scenarios)) {
    throw new Error("Invalid or missing synthetic manifest");
  }
  const ids = new Set<string>();
  const traces: Record<string, Record<AblationArm, SyntheticTrace>> = {};
  for (const scenario of manifest.scenarios) {
    if (!scenario.id || !scenario.session_id || ids.has(scenario.id)) throw new Error(`Missing or duplicate scenario id: ${scenario.id}`);
    ids.add(scenario.id);
    const actualArms = Object.keys(scenario.traces ?? {}).sort();
    if (canonicalJson(actualArms) !== canonicalJson([...ABLATION_ARMS].sort())) {
      throw new Error(`Unexpected ablation arms for ${scenario.id}`);
    }
    traces[scenario.id] = {} as Record<AblationArm, SyntheticTrace>;
    for (const arm of ABLATION_ARMS) {
      const entry = scenario.traces?.[arm];
      const expectedFile = `fixtures/${scenario.id}.${arm}.json`;
      if (!entry || entry.file !== expectedFile || !entry.sha256) throw new Error(`Missing frozen ${arm} trace for ${scenario.id}`);
      const trace = readJsonFile(join(directory, entry.file)) as SyntheticTrace;
      if (trace.session?.id !== scenario.session_id) throw new Error(`Trace session id changed for ${scenario.id}/${arm}`);
      if (traceHash(trace) !== entry.sha256) throw new Error(`Frozen trace hash changed for ${scenario.id}/${arm}`);
      traces[scenario.id][arm] = trace;
    }
  }
  return { manifest, traces };
}
