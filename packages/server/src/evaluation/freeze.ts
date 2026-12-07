import { resolve } from "node:path";
import { canonicalJson } from "./hash.js";
import { loadFrozenCorpus, writeFrozenCorpus } from "./fixture-files.js";

const write = process.argv.includes("--write");
const directory = resolve(process.argv.find((arg) => arg.endsWith("synthetic")) ?? "evaluation/synthetic");
process.env.AGENTLENS_DB = ":memory:";
const { generateSyntheticCorpus } = await import("./corpus-store.js");
const generated = generateSyntheticCorpus();

if (write) {
  writeFrozenCorpus(directory, generated);
  console.log(`Froze ${generated.manifest.scenarios.length} synthetic scenarios in ${directory}`);
} else {
  const frozen = loadFrozenCorpus(directory);
  if (canonicalJson(frozen.manifest) !== canonicalJson(generated.manifest)) {
    throw new Error("Generated corpus differs from frozen manifest; inspect the diff before refreezing");
  }
  console.log(`Verified ${frozen.manifest.scenarios.length} frozen synthetic scenarios`);
}
