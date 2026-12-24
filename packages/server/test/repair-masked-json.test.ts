import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import Database from "better-sqlite3";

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
      fine: JSON.stringify({ content: MASK }),
    };
    const old = new Database(path);
    old.pragma("user_version = 0");
    const add = old.prepare(`INSERT INTO events (id, session_id, turn_id, type, raw, seq) VALUES (?, 's', 't', 'tool.response', ?, 1)`);
    for (const [id, raw] of Object.entries(fixed)) add.run(id, raw.replace(/(connection-string\])\\+"/g, '$1"'));
    add.run("zz-hopeless", `{"content": ${MASK}`);
    old.close();

    const rows = Object.fromEntries((JSON.parse(open()) as { id: string; raw: string }[]).map((r) => [r.id, r.raw]));
    for (const [id, raw] of Object.entries(fixed)) assert.deepEqual(JSON.parse(rows[id]), JSON.parse(raw), id);
    assert.equal(JSON.parse(rows["zz-hopeless"]).content, `{"content": ${MASK}`, "kept as text rather than dropped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
