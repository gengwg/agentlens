import { existsSync } from "node:fs";
import { db } from "./db.js";
import { maskText, redactSecrets } from "./redact-secrets.js";

// Masking guards writes, so anything stored before it existed is still in the
// clear: event bodies from before v0.10.0, session titles and turn errors from
// before v0.12.4, investigation snapshots containing those same fields, and
// first prompts and titles kept in the reading cursors.
// This walks the store once and masks what is left.
//
// Safe to run over everything, repeatedly: masking is idempotent. A mask
// literal contains no pattern, so an already-masked row comes back byte for
// byte. Masks need no JSON escaping, and private-key bodies stop at quotes,
// so replacements stay within the serialized string where they started.
//
//   agentlens redact-history            what would change
//   agentlens redact-history --apply    change it, after copying the database

type Change = { events: number; titles: number; errors: number; snapshots: number; cursors: number };

export function scan(): Change {
  const counts: Change = { events: 0, titles: 0, errors: 0, snapshots: 0, cursors: 0 };
  for (const { raw } of db.prepare(`SELECT raw FROM events`).iterate() as Iterable<{ raw: string }>)
    if (redactSecrets(raw) !== raw) counts.events++;
  for (const { title } of db.prepare(`SELECT title FROM sessions WHERE title IS NOT NULL`).iterate() as Iterable<{ title: string }>)
    if (maskText(title) !== title) counts.titles++;
  for (const { error } of db.prepare(`SELECT error FROM turns WHERE error IS NOT NULL`).iterate() as Iterable<{ error: string }>)
    if (maskText(error) !== error) counts.errors++;
  for (const { snapshot } of db.prepare(`SELECT snapshot FROM investigation_snapshots`).iterate() as Iterable<{ snapshot: string }>)
    if (redactSecrets(snapshot) !== snapshot) counts.snapshots++;
  for (const { state } of db.prepare(`SELECT state FROM cursors`).iterate() as Iterable<{ state: string }>)
    if (redactSecrets(state) !== state) counts.cursors++;
  return counts;
}

export function apply(): Change {
  const counts: Change = { events: 0, titles: 0, errors: 0, snapshots: 0, cursors: 0 };
  // seq is left alone on purpose: a shipper has already sent these events with
  // their content stripped, so there is nothing for the shared server to catch
  // up on, and bumping it would resend tens of thousands of rows for nothing.
  const setRaw = db.prepare(`UPDATE events SET raw = ? WHERE id = ?`);
  const setTitle = db.prepare(`UPDATE sessions SET title = ? WHERE id = ?`);
  const setError = db.prepare(`UPDATE turns SET error = ? WHERE id = ?`);
  const setSnapshot = db.prepare(`UPDATE investigation_snapshots SET snapshot = ? WHERE id = ?`);
  const setCursor = db.prepare(`UPDATE cursors SET state = ? WHERE rowid = ?`);

  db.transaction(() => {
    for (const { id, raw } of db.prepare(`SELECT id, raw FROM events`).all() as { id: string; raw: string }[]) {
      const masked = redactSecrets(raw);
      if (masked !== raw) (setRaw.run(masked, id), counts.events++);
    }
    for (const { id, title } of db.prepare(`SELECT id, title FROM sessions WHERE title IS NOT NULL`).all() as { id: string; title: string }[]) {
      const masked = maskText(title);
      if (masked !== title) (setTitle.run(masked, id), counts.titles++);
    }
    for (const { id, error } of db.prepare(`SELECT id, error FROM turns WHERE error IS NOT NULL`).all() as { id: string; error: string }[]) {
      const masked = maskText(error);
      if (masked !== error) (setError.run(masked, id), counts.errors++);
    }
    for (const { id, snapshot } of db.prepare(`SELECT id, snapshot FROM investigation_snapshots`).all() as { id: string; snapshot: string }[]) {
      const masked = redactSecrets(snapshot);
      if (masked !== snapshot) (setSnapshot.run(masked, id), counts.snapshots++);
    }
    for (const { id, state } of db.prepare(`SELECT rowid AS id, state FROM cursors`).all() as { id: number; state: string }[]) {
      const masked = redactSecrets(state);
      if (masked !== state) (setCursor.run(masked, id), counts.cursors++);
    }
  })();
  return counts;
}

const describe = (c: Change) => `${c.events} events, ${c.titles} titles, ${c.errors} turn errors, ${c.snapshots} snapshots, ${c.cursors} cursors`;

export function backfillMain(argv: string[]) {
  const path = process.env.AGENTLENS_DB ?? "agentlens.db";
  if (!argv.includes("--apply")) {
    const found = scan();
    console.log(`${path}: ${describe(found)} hold something the masker would remove`);
    console.log(Object.values(found).some(Boolean) ? "run again with --apply to mask them" : "nothing to do");
    return;
  }
  // The store is the only copy of this history; keep one before rewriting it.
  // Named to match the *.db-* ignore rule: this file is the whole store.
  const backup = `${path}-bak-before-redact`;
  if (path !== ":memory:" && existsSync(path) && !existsSync(backup)) {
    // Not a file copy: rows a running server wrote may still be in the -wal file.
    db.prepare(`VACUUM INTO ?`).run(backup);
    console.log(`copied ${path} to ${backup}`);
  }
  console.log(`masked ${describe(apply())}`);
  // SQLite leaves the old text in freed pages and in the log until both are rewritten.
  db.exec(`VACUUM`);
  db.pragma(`wal_checkpoint(TRUNCATE)`);
}
