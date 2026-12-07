import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadFrozenCorpus, readJsonFile, writeJsonFile } from "./fixture-files.js";
import { contentHash } from "./hash.js";
import { scoreEvaluationWithSplits, type PredictionRecord } from "./score.js";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const directory = resolve(option("--corpus") ?? "evaluation/synthetic");
const split = (option("--split") ?? "all") as "discovery" | "confirmation" | "all";
if (!["discovery", "confirmation", "all"].includes(split)) throw new Error("--split must be discovery, confirmation or all");
const output = resolve(option("--output") ?? join(directory, "runs", split));
const { manifest, traces } = loadFrozenCorpus(directory);
const config = readJsonFile(join(output, "config.json")) as Record<string, unknown>;
if (
  config.corpus_id !== manifest.corpus_id
  || config.corpus_manifest_sha256 !== contentHash(manifest)
  || config.protocol_sha256 !== contentHash(readJsonFile(join(directory, "protocol.json")))
  || config.split !== split
) {
  throw new Error("Run configuration does not match the frozen corpus, protocol and split");
}
const predictions = readdirSync(join(output, "predictions"))
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => readJsonFile(join(output, "predictions", file)) as PredictionRecord);
const scenarios = manifest.scenarios.filter((scenario) => split === "all" || scenario.split === split);
const scores = scoreEvaluationWithSplits({ ...manifest, scenarios }, traces, predictions);
writeJsonFile(join(output, "scores.json"), { ...scores, split });
console.log(`Scores written to ${join(output, "scores.json")}`);
