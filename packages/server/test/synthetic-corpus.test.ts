import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import "./fixtures.ts";
import { generateSyntheticCorpus } from "../src/evaluation/corpus-store.ts";
import { loadFrozenCorpus, writeFrozenCorpus, writeJsonFile } from "../src/evaluation/fixture-files.ts";
import { canonicalJson, traceHash } from "../src/evaluation/hash.ts";
import { ABLATION_ARMS } from "../src/evaluation/ablations.ts";
import { FAILURE_CODES } from "../src/failure-codes.ts";

const directory = resolve("evaluation/synthetic");

test("frozen corpus covers the existing vocabulary, controls, ambiguity and split families", () => {
  const { manifest } = loadFrozenCorpus(directory);
  assert.equal(manifest.scenarios.length, 8);
  assert.deepEqual(new Set(manifest.scenarios.map((s) => s.split)), new Set(["discovery", "confirmation"]));
  assert.deepEqual(new Set(manifest.scenarios.flatMap((s) => s.expected_codes)), new Set(Object.keys(FAILURE_CODES)));
  assert.ok(manifest.scenarios.some((s) => s.root_cause === "no-failure"));
  assert.ok(manifest.scenarios.some((s) => s.plausible_codes.length > 1));
  const familySplits = new Map<string, string>();
  for (const scenario of manifest.scenarios) {
    const previous = familySplits.get(scenario.family);
    assert.ok(previous === undefined || previous === scenario.split, `${scenario.family} crosses evaluation splits`);
    familySplits.set(scenario.family, scenario.split);
  }
});

test("generator output exactly matches every frozen trace and manifest hash", () => {
  const generated = generateSyntheticCorpus();
  const frozen = loadFrozenCorpus(directory);
  assert.equal(canonicalJson(generated.manifest), canonicalJson(frozen.manifest));
  for (const scenario of frozen.manifest.scenarios) {
    for (const arm of ABLATION_ARMS) {
      assert.equal(traceHash(generated.traces[scenario.id][arm]), scenario.traces[arm].sha256, `${scenario.id}/${arm}`);
      assert.equal(traceHash(frozen.traces[scenario.id][arm]), scenario.traces[arm].sha256, `${scenario.id}/${arm}`);
    }
  }
});

test("model-visible trace identities and titles do not reveal generator labels", () => {
  const { manifest, traces } = loadFrozenCorpus(directory);
  for (const scenario of manifest.scenarios) {
    const full = traces[scenario.id].full;
    assert.match(scenario.session_id, /^synthetic:[0-9a-f]{24}$/);
    assert.equal(full.session.title, "Synthetic evaluation trace");
    assert.ok(full.events.every((event) => event.id.startsWith(`${scenario.session_id}:t1:`)));
    const visible = canonicalJson(full);
    assert.ok(!visible.includes(`synthetic:${scenario.id}`), scenario.id);
    assert.ok(!visible.includes(scenario.root_cause), scenario.id);
  }
});

test("every decisive ablation changes content while preserving event identity and shared event types", () => {
  const { manifest, traces } = loadFrozenCorpus(directory);
  for (const scenario of manifest.scenarios) {
    const full = traces[scenario.id].full;
    const decisive = traces[scenario.id]["decisive-evidence-removed"];
    assert.notEqual(traceHash(full), traceHash(decisive), scenario.id);
    assert.deepEqual(decisive.events.map((e) => [e.id, e.type]), full.events.map((e) => [e.id, e.type]), scenario.id);
    assert.equal(decisive.session.id, scenario.session_id);
    for (const target of scenario.decisive_targets) {
      if (target.kind !== "timing") assert.ok("expected" in target, `${scenario.id} target must verify its original content`);
    }
    if (scenario.id === "retry-loop") {
      assert.equal(full.retries.length, 2, "sessionTrace derives both retries from the stored calls");
      assert.equal(decisive.retries.length, 2);
      assert.ok(decisive.retries.every((retry) => retry.sameArgs === null));
    }
  }
});

test("frozen loader rejects unexpected ablation arm keys", () => {
  const generated = generateSyntheticCorpus();
  const directory = mkdtempSync(join(tmpdir(), "agentlens-extra-arm-"));
  writeFrozenCorpus(directory, generated);
  const manifest = structuredClone(generated.manifest);
  (manifest.scenarios[0].traces as any).unexpected = manifest.scenarios[0].traces.full;
  writeJsonFile(join(directory, "manifest.json"), manifest);
  assert.throws(() => loadFrozenCorpus(directory), /Unexpected ablation arms/);
});
