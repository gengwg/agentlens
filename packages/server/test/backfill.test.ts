import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { db, ensureSnapshot, readSnapshot, seedSession } from "./fixtures.ts";

const { apply, backfillMain, scan } = await import("../src/backfill.ts");
const { redactSecrets } = await import("../src/redact-secrets.ts");

// Rows written before masking existed. Inserted straight through SQL, since the
// point is that they bypassed the guarded writers.
const key = "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij";

test("history written before masking is found and masked, once", () => {
  seedSession("bf-old", { turns: [{ id: "bf-t1" }] });
  db.prepare(`INSERT INTO events (id, session_id, turn_id, type, created_at, raw, seq)
    VALUES (?, ?, ?, 'tool.response', '2026-09-01T00:00:00Z', ?, 999999)`)
    .run("bf-e1", "bf-old", "bf-t1", JSON.stringify({ content: `token is ${key}` }));
  db.prepare(`UPDATE sessions SET title = ? WHERE id = ?`).run(`deploy with ${key}`, "bf-old");
  db.prepare(`UPDATE turns SET error = ? WHERE id = ?`).run(`auth failed for ${key}`, "bf-t1");
  const snapshot = ensureSnapshot("bf-old");

  const found = scan();
  assert.ok(found.events >= 1 && found.titles >= 1 && found.errors >= 1 && found.snapshots >= 1, JSON.stringify(found));

  const changed = apply();
  assert.equal(changed.events, found.events);
  assert.equal(changed.titles, found.titles);
  assert.equal(changed.errors, found.errors);
  assert.equal(changed.snapshots, found.snapshots);

  const row = db.prepare(`SELECT raw FROM events WHERE id = ?`).get("bf-e1") as { raw: string };
  const s = db.prepare(`SELECT title FROM sessions WHERE id = ?`).get("bf-old") as { title: string };
  const t = db.prepare(`SELECT error FROM turns WHERE id = ?`).get("bf-t1") as { error: string };
  for (const text of [row.raw, s.title, t.error]) {
    assert.ok(!text.includes(key), text);
    assert.ok(text.includes("[REDACTED:github-pat]"));
  }
  assert.ok(row.raw.includes("token is"), "surrounding text survives");
  assert.deepEqual(JSON.parse(row.raw).content, "token is [REDACTED:github-pat]", "still valid JSON");
  assert.ok(!JSON.stringify(readSnapshot(snapshot.id)).includes(key), "snapshots are masked by the same pass");

  // Idempotent: a second pass finds nothing, which is what makes it safe to run
  // over every row rather than tracking which are old.
  assert.deepEqual(scan(), { events: 0, titles: 0, errors: 0, snapshots: 0, cursors: 0, reports: 0, watches: 0 });
  assert.deepEqual(apply(), { events: 0, titles: 0, errors: 0, snapshots: 0, cursors: 0, reports: 0, watches: 0 });
});

test("the pass leaves the shipping cursor alone", () => {
  // seq must not move: a shipper already sent these events without content, so
  // bumping it would resend everything for no gain.
  const before = db.prepare(`SELECT seq FROM events WHERE id = ?`).get("bf-e1") as { seq: number };
  apply();
  const after = db.prepare(`SELECT seq FROM events WHERE id = ?`).get("bf-e1") as { seq: number };
  assert.equal(after.seq, before.seq);
});

test("a mask literal is not a secret", () => {
  assert.equal(redactSecrets("[REDACTED:bearer-token] [REDACTED:private-key]"), "[REDACTED:bearer-token] [REDACTED:private-key]");
});

test("a snapshot-only redaction does not report nothing to do", () => {
  db.prepare(`INSERT INTO investigation_snapshots (id, session_id, revision, snapshot) VALUES (?, ?, ?, ?)`)
    .run("bf-snapshot-only", "bf-old", 1, JSON.stringify({ content: key }));
  const logs: string[] = [];
  const original = console.log;
  console.log = (line: string) => logs.push(line);
  try {
    backfillMain([]);
  } finally {
    console.log = original;
  }
  assert.ok(logs.some((line) => line.includes("run again with --apply")), logs.join("\n"));
  assert.ok(!logs.includes("nothing to do"), logs.join("\n"));
});

test("--apply leaves no copy in the store's files and backs up everything a running server wrote", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentlens-backfill-"));
  const path = join(dir, "store.db");
  const env = { ...process.env, AGENTLENS_DB: path };
  const run = (...args: string[]) => execFileSync(process.execPath, ["--import", "tsx", ...args], { env, encoding: "utf8" });
  let server: Database.Database | undefined;
  try {
    run("-e", `await import("./src/db.ts")`); // creates the schema
    server = new Database(path); // a running server keeps the write-ahead log open
    server.pragma("wal_autocheckpoint = 0");
    const add = server.prepare(`INSERT INTO events (id, session_id, turn_id, type, raw, seq) VALUES (?, 's', 't', 'tool.response', ?, 1)`);
    for (let i = 0; i < 200; i++) add.run(`e${i}`, JSON.stringify({ content: `${i} ${key} ${"x".repeat(i * 20)}` }));
    server.prepare(`INSERT INTO cursors (source, key, state) VALUES ('claude-code', 'k', ?)`).run(JSON.stringify({ first_prompt: key }));

    server.prepare(`INSERT INTO reports (title, body) VALUES (?, ?)`).run(`about ${key}`, "used postgresql://u:hunter2@h/db");
    server.prepare(`INSERT INTO mr_watches (project, mr_iid, head_sha, session_id, state, detail, created_at, last_checked_at) VALUES ('g/p', 1, 'abc', 's', 'done', ?, '2026-09-01', '2026-09-01')`).run(`failed: ${key}`);
    chmodSync(path, 0o600);
    writeFileSync(`${path}-bak-before-redact.partial`, "left by a run that ran out of disk space");

    assert.match(run("src/index.ts", "redact-history", "--apply"), /masked 200 events/);

    const files = readdirSync(dir).filter((f) => !f.includes("bak"));
    for (const f of files) assert.ok(!readFileSync(join(dir, f)).includes(key) && !readFileSync(join(dir, f)).includes("hunter2"), `${f} still holds a secret`);
    assert.equal(statSync(join(dir, "store.db-bak-before-redact")).mode & 0o777, 0o600);
    const backup = new Database(join(dir, "store.db-bak-before-redact"), { readonly: true });
    assert.equal((backup.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n, 200);
    backup.close();
  } finally {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--apply says so when another process keeps the old text in the files", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentlens-backfill-"));
  const path = join(dir, "store.db");
  const env = { ...process.env, AGENTLENS_DB: path };
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", ...args], { env, encoding: "utf8" });
  let reader: Database.Database | undefined;
  try {
    run("-e", `await import("./src/db.ts")`);
    reader = new Database(path);
    reader.prepare(`INSERT INTO events (id, session_id, turn_id, type, raw, seq) VALUES ('e', 's', 't', 'x', ?, 1)`).run(JSON.stringify({ content: key }));
    reader.exec("BEGIN"); // a long read keeps the write-ahead log from being emptied
    reader.prepare("SELECT COUNT(*) FROM events").get();
    const { status, stderr } = run("src/index.ts", "redact-history", "--apply");
    assert.equal(status, 1);
    assert.match(stderr, /stop the server and run this again/);
    reader.exec("COMMIT");
    assert.equal(run("src/index.ts", "redact-history", "--apply").status, 0);
    for (const f of readdirSync(dir).filter((f) => !f.includes("bak"))) assert.ok(!readFileSync(join(dir, f)).includes(key), f);
  } finally {
    reader?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
