import assert from "node:assert/strict";
import { test } from "node:test";

process.env.AGENTLENS_DB = ":memory:";
const { db } = await import("../src/db.ts");
const { assertOnlySyntheticSessions, generateSyntheticCorpus } = await import("../src/evaluation/corpus-store.ts");

test("discovery materialization does not expose confirmation sessions in SQLite", () => {
  const generated = generateSyntheticCorpus("discovery");
  const stored = (db.prepare(`SELECT id FROM sessions ORDER BY id`).all() as { id: string }[]).map((row) => row.id);
  const expected = generated.manifest.scenarios.map((scenario) => scenario.session_id).sort();
  assert.equal(generated.manifest.scenarios.length, 4);
  assert.ok(generated.manifest.scenarios.every((scenario) => scenario.split === "discovery"));
  assert.deepEqual(stored, expected);
  assert.doesNotThrow(() => assertOnlySyntheticSessions(expected));
  db.prepare(`INSERT INTO sessions (id) VALUES ('real-session')`).run();
  assert.throws(() => assertOnlySyntheticSessions(expected), /non-evaluation/);
});
