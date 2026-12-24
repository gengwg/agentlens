import { closeSync, existsSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import { db } from "./db.js";
import { redactSecrets, redactText } from "./redact-secrets.js";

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

// What to report it as, where it is, and whether it holds JSON or plain text.
const COLUMNS = [
  ["events", "events", "raw", redactSecrets],
  ["titles", "sessions", "title", redactText],
  ["errors", "turns", "error", redactText],
  ["snapshots", "investigation_snapshots", "snapshot", redactSecrets],
  ["cursors", "cursors", "state", redactSecrets],
  ["reports", "reports", "title", redactText],
  ["reports", "reports", "body", redactText],
  ["watches", "mr_watches", "detail", redactText],
  ["watches", "mr_watches", "web_url", redactText],
] as const;
type Change = Record<(typeof COLUMNS)[number][0], number>;

function walk(change?: (table: string, column: string, id: number, text: string) => void): Change {
  const counts: Change = { events: 0, titles: 0, errors: 0, snapshots: 0, cursors: 0, reports: 0, watches: 0 };
  for (const [name, table, column, mask] of COLUMNS) {
    const rows = db.prepare(`SELECT rowid AS id, ${column} AS text FROM ${table} WHERE ${column} IS NOT NULL`);
    // Keep only what changes: the store can be larger than memory, and SQLite
    // cannot write while it is still reading.
    const changed: [number, string][] = [];
    for (const { id, text } of rows.iterate() as Iterable<{ id: number; text: string }>) {
      const masked = mask(text);
      if (masked === text) continue;
      counts[name]++;
      if (change) changed.push([id, masked]);
    }
    for (const [id, masked] of changed) change!(table, column, id, masked);
  }
  return counts;
}

export const scan = () => walk();

// seq is left alone on purpose: a shipper has already sent these events with
// their content stripped, so there is nothing for the shared server to catch
// up on, and bumping it would resend tens of thousands of rows for nothing.
export const apply = () =>
  db.transaction(() => walk((table, column, id, text) => db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(text, id))).immediate();

const describe = (c: Change) =>
  `${c.events} events, ${c.titles} titles, ${c.errors} turn errors, ${c.snapshots} snapshots, ${c.cursors} cursors, ${c.reports} report texts, ${c.watches} MR watches`;

// The store is the only copy of this history; keep one before rewriting it. Not
// a file copy: rows a running server wrote may still be in the -wal file. It
// holds the secrets, so it is never readable by more people than the store, and
// it gets its name only once it is complete.
function backUp(path: string, backup: string) {
  const partial = `${backup}.partial`;
  rmSync(partial, { force: true });
  closeSync(openSync(partial, "wx", statSync(path).mode & 0o777));
  try {
    db.prepare(`VACUUM INTO ?`).run(partial);
    renameSync(partial, backup);
  } catch (err) {
    rmSync(partial, { force: true });
    throw err;
  }
}

export function backfillMain(argv: string[]) {
  const path = process.env.AGENTLENS_DB ?? "agentlens.db";
  if (!argv.includes("--apply")) {
    const found = scan();
    console.log(`${path}: ${describe(found)} hold something the masker would remove`);
    console.log(Object.values(found).some(Boolean) ? "run again with --apply to mask them" : "nothing to do");
    return;
  }
  // Named to match the *.db-* ignore rule: this file is the whole store.
  const backup = `${path}-bak-before-redact`;
  if (path !== ":memory:" && existsSync(path) && !existsSync(backup)) {
    backUp(path, backup);
    console.log(`copied ${path} to ${backup}`);
  }
  console.log(`masked ${describe(apply())}`);
  // SQLite leaves the old text in freed pages and in the log until both are rewritten.
  const left = "the old text may still be in the database files; stop the server and run this again";
  try {
    db.exec(`VACUUM`);
    const [{ busy }] = db.pragma(`wal_checkpoint(TRUNCATE)`) as { busy: number }[];
    if (busy) throw new Error("the database is in use");
  } catch (err) {
    console.error(`${(err as Error).message}: ${left}`);
    process.exitCode = 1;
  }
}
