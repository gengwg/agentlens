import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import Database from "better-sqlite3";

const { repairMaskedJson } = await import("../src/repair-masked-json.ts");

const MASK = "[REDACTED:connection-string]";

// Versions up to 0.15.0 took the backslash of a closing \\" with the secret,
// and one such row made every dashboard query fail.
test("opening a store repairs rows that the old masking broke", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentlens-repair-"));
  const path = join(dir, "store.db");
  const open = () =>
    execFileSync(process.execPath, ["--import", "tsx", "-e",
      `const m = await import("./src/db.ts"); console.log(JSON.stringify(m.db.prepare("SELECT id, raw FROM events ORDER BY id").all()))`,
    ], { env: { ...process.env, AGENTLENS_DB: path }, encoding: "utf8" });
  try {
    open(); // creates the schema
    const fixed = {
      one: JSON.stringify({ content: `X="${MASK}" npm test`, n: 1 }),
      nested: JSON.stringify({ args: JSON.stringify({ cmd: `X="${MASK}" y` }) }),
      two: JSON.stringify({ a: `"${MASK}"`, b: MASK, c: `"${MASK}" z` }),
      deeper: JSON.stringify({ a: JSON.stringify({ b: JSON.stringify([`"${MASK}"`]) }) }),
      many: JSON.stringify({ content: `X="${MASK}"\n`.repeat(40) }),
      prose: JSON.stringify({ content: `{not json "${MASK}"` }),
      closing: JSON.stringify({ content: `X="${MASK}"\n`.repeat(12) + MASK, toolCallId: "c1", error: false }),
      mixed: JSON.stringify({ content: `X="${MASK}" y`, toolCalls: [{ arguments: JSON.stringify({ cmd: `Z="${MASK}"` }) }] }),
      bigNumber: `{"content":"X=\\"${MASK}\\" y","n":12345678901234567890}`,
      fine: JSON.stringify({ content: MASK }),
    };
    const old = new Database(path);
    const add = old.prepare(`INSERT INTO events (id, session_id, turn_id, type, raw, seq) VALUES (?, 's', 't', 'tool.response', ?, 1)`);
    for (const [id, raw] of Object.entries(fixed)) add.run(id, raw.replace(/(connection-string\])\\+"/g, '$1"'));
    add.run("zz-hopeless", `{"content": ${MASK}`);
    old.close();

    const rows = Object.fromEntries((JSON.parse(open()) as { id: string; raw: string }[]).map((r) => [r.id, r.raw]));
    for (const [id, raw] of Object.entries(fixed)) assert.deepEqual(JSON.parse(rows[id]), JSON.parse(raw), id);
    assert.ok(rows.bigNumber.endsWith("12345678901234567890}"), "the rest of the text is untouched");
    assert.equal(JSON.parse(rows["zz-hopeless"]).content, `{"content": ${MASK}`, "kept as text rather than dropped");

    // An older version may write such a row again after an upgrade.
    const again = new Database(path);
    again.prepare(`UPDATE events SET raw = ? WHERE id = 'one'`).run(fixed.one.replace(/(connection-string\])\\+"/g, '$1"'));
    again.close();
    open();
    const after = new Database(path, { readonly: true });
    assert.deepEqual(after.prepare(`SELECT COUNT(*) AS n FROM events WHERE NOT json_valid(raw)`).get(), { n: 0 });
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two processes can open the same broken store at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agentlens-repair-"));
  const path = join(dir, "store.db");
  const env = { ...process.env, AGENTLENS_DB: path };
  const start = () => promisify(execFile)(process.execPath, ["--import", "tsx", "-e", `await import("./src/db.ts")`], { env });
  try {
    await start();
    const store = new Database(path);
    const add = store.prepare(`INSERT OR REPLACE INTO events (id, session_id, turn_id, type, raw, seq) VALUES (?, 's', 't', 'x', ?, 1)`);
    for (let round = 0; round < 4; round++) {
      store.transaction(() => { for (let i = 0; i < 300; i++) add.run(`e${i}`, `{"content":"X=\\"${MASK}" ${i}"}`); })();
      await Promise.all([start(), start(), start()]);
      assert.deepEqual(store.prepare(`SELECT COUNT(*) AS n FROM events WHERE NOT json_valid(raw)`).get(), { n: 0 });
    }
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rows with many quoted URLs are repaired quickly", () => {
  const line = JSON.stringify({ level: "info", url: MASK });
  const good = JSON.stringify({ content: `${line}\n`.repeat(300), toolCallId: "c1" });
  const started = performance.now();
  for (let i = 0; i < 40; i++) {
    const value = JSON.parse(repairMaskedJson(good.replace(/(connection-string\])\\+"/g, '$1"')));
    assert.equal(value.toolCallId, "c1");
  }
  repairMaskedJson('{"a":"' + `${MASK}"x`.repeat(5000));
  assert.ok(performance.now() - started < 3000, `${Math.round(performance.now() - started)} ms`);
});
