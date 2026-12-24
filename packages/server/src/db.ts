import Database from "better-sqlite3";
import { branchOf } from "./git-branch.js";
import { codingStateFor } from "./coding-state.js";
import type { MrWatchRecord } from "./gitlab-watch.js";
import { maskText, redactEventRaw } from "./redact-secrets.js";
import { repairMaskedJson } from "./repair-masked-json.js";
import { sessionRetries, type ToolRow } from "./retries.js";

export const db = new Database(process.env.AGENTLENS_DB ?? "agentlens.db");
db.pragma("journal_mode = WAL");

db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent_name TEXT,
  title TEXT,
  created_at TEXT,
  updated_at TEXT,
  created_by TEXT,
  source TEXT DEFAULT 'trueforge',
  branch TEXT
);
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  created_at TEXT,
  completed_at TEXT,
  status TEXT,
  error TEXT,
  ingested INTEGER DEFAULT 0,
  pending_actions INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  thread_id TEXT,
  type TEXT NOT NULL,
  created_at TEXT,
  raw TEXT NOT NULL,
  seq INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, id);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id);
CREATE INDEX IF NOT EXISTS idx_events_turn ON events(turn_id);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE TABLE IF NOT EXISTS report_codes (
  report_id INTEGER NOT NULL REFERENCES reports(id),
  session_id TEXT NOT NULL,
  code TEXT NOT NULL,
  PRIMARY KEY (report_id, session_id, code)
);
CREATE TABLE IF NOT EXISTS investigations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target_session_id TEXT,
  revision INTEGER NOT NULL,
  trueforge_session_id TEXT,
  trueforge_turn_id TEXT,
  created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE TABLE IF NOT EXISTS investigation_snapshots (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE TABLE IF NOT EXISTS report_keys (
  dedupe_key TEXT PRIMARY KEY,
  report_id INTEGER NOT NULL REFERENCES reports(id),
  investigation_id TEXT
);
CREATE TABLE IF NOT EXISTS model_prices (
  model TEXT PRIMARY KEY,
  input REAL, output REAL, cache_read REAL, cache_write REAL
);
CREATE TABLE IF NOT EXISTS mr_watches (
  project TEXT NOT NULL,
  mr_iid INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  session_id TEXT NOT NULL,
  state TEXT NOT NULL,
  pipeline_status TEXT,
  web_url TEXT,
  detail TEXT,
  created_at TEXT NOT NULL,
  last_checked_at TEXT NOT NULL,
  PRIMARY KEY (project, mr_iid, head_sha)
);
CREATE INDEX IF NOT EXISTS idx_mr_watches_session ON mr_watches(session_id, created_at);
CREATE TABLE IF NOT EXISTS cursors (
  source TEXT NOT NULL,
  key TEXT NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY (source, key)
);
`);

// Migrations for databases created before these columns existed.
for (const sql of [
  `ALTER TABLE turns ADD COLUMN pending_actions INTEGER DEFAULT 0`,
  `ALTER TABLE sessions ADD COLUMN source TEXT DEFAULT 'trueforge'`,
  `ALTER TABLE events ADD COLUMN seq INTEGER`,
  `ALTER TABLE sessions ADD COLUMN branch TEXT`,
]) {
  try {
    db.exec(sql);
  } catch {
    // column already exists
  }
}

// Up to 0.15.0 a masked connection string took the backslash of a closing \\"
// with it, and one row of invalid JSON fails every query that reads raw. Put
// the backslashes back, once per store.
if ((db.pragma("user_version", { simple: true }) as number) < 1) {
  db.transaction(() => {
    const broken = `LIKE '%[REDACTED:connection-string]%' AND NOT json_valid`;
    for (const { id, raw } of db.prepare(`SELECT id, raw FROM events WHERE raw ${broken}(raw)`).all() as { id: string; raw: string }[])
      db.prepare(`UPDATE events SET raw = ? WHERE id = ?`).run(repairMaskedJson(raw), id);
    for (const { id, snapshot } of db.prepare(`SELECT id, snapshot FROM investigation_snapshots WHERE snapshot ${broken}(snapshot)`).all() as { id: string; snapshot: string }[])
      db.prepare(`UPDATE investigation_snapshots SET snapshot = ? WHERE id = ?`).run(repairMaskedJson(snapshot), id);
    db.pragma("user_version = 1");
  })();
}

// `seq` is bumped on every event write, insert or update, so a shipper can ask
// for what changed since it last looked. created_at cannot answer that: it
// comes from the harness log, so it can arrive out of order, and a source that
// corrects a record in place (OpenCode) keeps the original timestamp.
db.exec(`CREATE INDEX IF NOT EXISTS idx_events_seq ON events(seq)`);
db.exec(`UPDATE events SET seq = rowid WHERE seq IS NULL`);
const NEXT_SEQ = `(SELECT IFNULL(MAX(seq), 0) + 1 FROM events)`;

const upsertSessionStmt = db.prepare(`
  INSERT INTO sessions (id, agent_name, title, created_at, updated_at, created_by, source, branch)
  VALUES (@id, @agent_name, @title, @created_at, @updated_at, @created_by, @source, @branch)
  ON CONFLICT(id) DO UPDATE SET title=@title, updated_at=MAX(COALESCE(updated_at,''), @updated_at),
    branch=COALESCE(branch, @branch)
`);

// Adapters pass the working directory they already know; the branch is read
// from .git/HEAD once and never overwritten, so a session keeps the branch it
// started on. Callers that have no directory (TrueForge) simply get null.
export const upsertSession = {
  run: (s: {
    id: string;
    agent_name: string;
    title: string | null;
    created_at: string | null;
    updated_at: string | null;
    created_by: string;
    source: string;
    cwd?: string | null;
    // A shipped session carries the sender's branch; there is no working
    // directory to read on the receiving machine.
    branch?: string | null;
    // A title is the first 80 characters of the first prompt, so it can carry a
    // secret exactly as a prompt can.
  }) => upsertSessionStmt.run({ ...s, cwd: undefined, title: maskText(s.title), branch: s.branch ?? branchOf(s.cwd) }),
};

export const sessionSource = db.prepare(`SELECT source FROM sessions WHERE id = ?`);

const getCursorStmt = db.prepare(`SELECT state FROM cursors WHERE source = ? AND key = ?`);
const setCursorStmt = db.prepare(
  `INSERT INTO cursors (source, key, state) VALUES (?, ?, ?)
   ON CONFLICT(source, key) DO UPDATE SET state=excluded.state`,
);
export function getCursor<T>(source: string, key: string): T | undefined {
  const row = getCursorStmt.get(source, key) as { state: string } | undefined;
  return row ? JSON.parse(row.state) : undefined;
}
export function setCursor(source: string, key: string, state: unknown) {
  // A cursor can hold the first prompt until the session exists.
  setCursorStmt.run(source, key, redactEventRaw(JSON.stringify(state)));
}

const saveMrWatchStmt = db.prepare(`
  INSERT INTO mr_watches (
    project, mr_iid, head_sha, session_id, state, pipeline_status, web_url, detail, created_at, last_checked_at
  ) VALUES (
    @project, @mr_iid, @head_sha, @session_id, @state, @pipeline_status, @web_url, @detail, @created_at, @last_checked_at
  )
  ON CONFLICT(project, mr_iid, head_sha) DO UPDATE SET
    state=excluded.state,
    pipeline_status=excluded.pipeline_status,
    web_url=COALESCE(excluded.web_url, mr_watches.web_url),
    detail=excluded.detail,
    created_at=CASE WHEN @registration = 1 THEN excluded.created_at ELSE mr_watches.created_at END,
    last_checked_at=excluded.last_checked_at
`);

export function saveMrWatch(watch: MrWatchRecord, registration = false) {
  saveMrWatchStmt.run({ ...watch, registration: registration ? 1 : 0, web_url: maskText(watch.web_url), detail: maskText(watch.detail) });
}

export function mrWatchOwner(project: string, iid: number, headSha: string) {
  return (db.prepare(`SELECT session_id FROM mr_watches WHERE project = ? AND mr_iid = ? AND head_sha = ?`)
    .get(project, iid, headSha) as { session_id: string } | undefined)?.session_id;
}

export function activeMrWatches(): MrWatchRecord[] {
  return db.prepare(`SELECT * FROM mr_watches WHERE state = 'waiting'`).all() as MrWatchRecord[];
}

export function mrWatchesForSessions(sessionIds: string[]) {
  if (sessionIds.length === 0) return new Map<string, MrWatchRecord>();
  const placeholders = sessionIds.map(() => "?").join(",");
  const rows = db.prepare(`
    SELECT project, mr_iid, head_sha, session_id, state, pipeline_status, web_url, detail, created_at, last_checked_at FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC, rowid DESC) AS rn
      FROM mr_watches WHERE session_id IN (${placeholders})
    ) WHERE rn = 1
  `).all(...sessionIds) as MrWatchRecord[];
  return new Map(rows.map((row) => [row.session_id, row]));
}

// Newest turn that had started by `iso`; used to attach subagent events to
// the parent turn that was open when the subagent was spawned.
const turnAtStmt = db.prepare(
  `SELECT id FROM turns WHERE session_id = ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 1`,
);
export function turnAt(sessionId: string, iso: string): string | undefined {
  return (turnAtStmt.get(sessionId, iso) as { id: string } | undefined)?.id;
}

// Local harnesses never write a terminal marker when their process is killed
// mid-turn, so a turn idle for 30 minutes is closed as done. Adapters reopen
// it if records arrive later (a long tool run writes nothing meanwhile).
const sweepStmt = db.prepare(`
  UPDATE turns SET status = 'done',
    completed_at = (SELECT updated_at FROM sessions s WHERE s.id = turns.session_id)
  WHERE status = 'running'
    AND session_id IN (
      SELECT id FROM sessions
      WHERE source != 'trueforge' AND strftime('%s','now') - strftime('%s', updated_at) > 1800
    )
  RETURNING session_id
`);
const touchSweptSession = db.prepare(`UPDATE sessions SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`);
const sweep = db.transaction(() => {
  const swept = sweepStmt.all() as { session_id: string }[];
  // The ship cursor follows sessions, not turns: closing a turn must make the
  // session eligible for resend even when no event was written.
  for (const sessionId of new Set(swept.map((t) => t.session_id))) touchSweptSession.run(sessionId);
  return swept.length;
});
export function sweepStaleTurns() {
  return sweep();
}

const upsertTurnStmt = db.prepare(`
  INSERT INTO turns (id, session_id, created_at, completed_at, status, error, ingested, pending_actions)
  VALUES (@id, @session_id, @created_at, @completed_at, @status, @error, @ingested, @pending_actions)
  ON CONFLICT(id) DO UPDATE SET completed_at=@completed_at, status=@status, error=@error, ingested=@ingested, pending_actions=@pending_actions
`);

// A turn's error is model or tool text and can quote a key just as an event can.
export const upsertTurn = {
  run: (t: Record<string, unknown> & { error: string | null }) =>
    upsertTurnStmt.run({ ...t, error: maskText(t.error) }),
};

const insertEventStmt = db.prepare(`
  INSERT OR IGNORE INTO events (id, session_id, turn_id, thread_id, type, created_at, raw, seq)
  VALUES (@id, @session_id, @turn_id, @thread_id, @type, @created_at, @raw, ${NEXT_SEQ})
`);

// For sources that mutate records in place after first write (OpenCode).
const upsertEventStmt = db.prepare(`
  INSERT INTO events (id, session_id, turn_id, thread_id, type, created_at, raw, seq)
  VALUES (@id, @session_id, @turn_id, @thread_id, @type, @created_at, @raw, ${NEXT_SEQ})
  ON CONFLICT(id) DO UPDATE SET raw=excluded.raw, created_at=excluded.created_at, seq=${NEXT_SEQ}
`);

// Every adapter writes through one of these two, so masking secrets here covers
// all of them: prompts, model output, tool arguments and tool results alike.
// The statements keep their `.run(row)` shape so no call site changes.
type EventRow = {
  id: string;
  session_id: string;
  turn_id: string;
  thread_id: string | null;
  type: string;
  created_at: string | null;
  raw: string;
};
const masked = (e: EventRow): EventRow => ({ ...e, raw: redactEventRaw(e.raw) });
export const insertEvent = { run: (e: EventRow) => insertEventStmt.run(masked(e)) };
export const upsertEvent = { run: (e: EventRow) => upsertEventStmt.run(masked(e)) };

// TrueForge wraps MCP tool failures as a content string starting with {"error"
// (prefix match, not %error%, so tool output that merely quotes an error is
// not flagged). Other adapters set a normalized raw.error flag instead.
// A tool the user declined is a choice, not a failure, so those are excluded.
// OpenCode and dsh say "the user rejected"; a bare "rejected" would also hide
// real failures such as git's "! [rejected]".
// `s` is the sessions row of the enclosing query.
const DENIED = `(json_extract(e.raw,'$.content') LIKE '%Permission for this action was denied%'
  OR json_extract(e.raw,'$.content') LIKE '%doesn''t want to proceed%'
  OR json_extract(e.raw,'$.content') LIKE '%[Request interrupted%'
  OR json_extract(e.raw,'$.content') LIKE '%user rejected%')`;
const TOOL_ERROR = `e.type = 'tool.response'
  AND (json_extract(e.raw,'$.error') = 1 OR (s.source = 'trueforge' AND json_extract(e.raw,'$.content') LIKE '{"error"%'))
  AND NOT ${DENIED}`;

// A fleet of a few thousand sessions makes the unfiltered rollup slow and the
// response large, so the table asks for one page and the server does the
// matching. `filter` uses EXISTS rather than the computed columns below, which
// would force the rollup over every session before discarding most of them.
const MATCH = {
  errors: `EXISTS (SELECT 1 FROM turns t WHERE t.session_id = s.id AND t.status = 'error')`,
  toolErrors: `EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.id AND ${TOOL_ERROR})`,
  approval: `(SELECT t.pending_actions FROM turns t WHERE t.session_id = s.id ORDER BY t.created_at DESC, t.id DESC LIMIT 1) > 0`,
} as const;

// Recency buries the interesting sessions once a cron job is in the fleet, so a
// session can also be ranked by how much it looks like it went wrong. Weights
// are blunt on purpose: a failed turn dominates, repeated tool failures matter
// next, then a long stall inside the session, then an unusual number of tool
// calls per turn (the shape of a loop). Each term is capped so one signal cannot
// swamp the rest, and every part reuses the predicates the UI already uses.
const PROBLEM_SCORE = `
  (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id AND t.status = 'error') * 50
  + MIN((SELECT COUNT(*) FROM events e WHERE e.session_id = s.id AND ${TOOL_ERROR}), 20) * 5
  + MIN(COALESCE((SELECT MAX(gap) FROM (
      SELECT strftime('%s', e.created_at) - LAG(strftime('%s', e.created_at)) OVER (ORDER BY e.created_at) gap
      FROM events e WHERE e.session_id = s.id AND e.created_at IS NOT NULL)), 0) / 60, 30)
  + MIN(MAX((SELECT COUNT(*) FROM events e WHERE e.session_id = s.id AND e.type = 'tool.response') * 1.0
      / MAX((SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id), 1) - 10, 0), 30)`;

export type SessionQuery = {
  limit?: number;
  q?: string;
  filter?: keyof typeof MATCH | null;
  sort?: "recent" | "score";
};

function where(opts: SessionQuery) {
  const parts: string[] = [];
  if (opts.q)
    parts.push(
      `(s.id LIKE @like OR s.agent_name LIKE @like OR s.title LIKE @like OR s.source LIKE @like OR s.branch LIKE @like)`,
    );
  if (opts.filter && MATCH[opts.filter]) parts.push(MATCH[opts.filter]);
  return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", like: `%${opts.q ?? ""}%` };
}

export function sessionCount(opts: SessionQuery = {}) {
  const w = where(opts);
  return (db.prepare(`SELECT COUNT(*) n FROM sessions s ${w.sql}`).get({ like: w.like }) as { n: number }).n;
}

// Resolve every model name seen in the store against the price table, so cost can
// be a plain join instead of string matching in SQL. Cheap: a handful of models.
const setPrice = db.prepare(
  `INSERT INTO model_prices (model, input, output, cache_read, cache_write)
   VALUES (@model, @input, @output, @cache_read, @cache_write)
   ON CONFLICT(model) DO UPDATE SET input=@input, output=@output, cache_read=@cache_read, cache_write=@cache_write`,
);

export function refreshPrices(priceFor: (m: string) => { input: number; output: number; cache_read: number; cache_write: number } | undefined) {
  const models = db
    .prepare(`SELECT DISTINCT json_extract(raw,'$.model') m FROM events WHERE type = 'model.message' AND json_extract(raw,'$.model') IS NOT NULL`)
    .all() as { m: string }[];
  let priced = 0;
  db.transaction(() => {
    for (const { m } of models) {
      const p = priceFor(m);
      if (!p) continue;
      setPrice.run({ model: m, ...p });
      priced++;
    }
  })();
  return { models: models.length, priced };
}

// Only events that carry a cache split can be priced: before that split, cache
// reads were folded into inputTokens, and charging those at the input rate
// overstates the bill by an order of magnitude. Older rows stay unpriced.
const COMPUTED_COST = `(
  SELECT SUM((COALESCE(json_extract(e.raw,'$.usage.inputTokens'),0) * p.input
            + COALESCE(json_extract(e.raw,'$.usage.outputTokens'),0) * p.output
            + COALESCE(json_extract(e.raw,'$.usage.cacheReadTokens'),0) * p.cache_read
            + COALESCE(json_extract(e.raw,'$.usage.cacheWriteTokens'),0) * p.cache_write) / 1000000.0)
  FROM events e JOIN model_prices p ON p.model = json_extract(e.raw,'$.model')
  WHERE e.session_id = s.id AND e.type = 'model.message'
    AND json_extract(e.raw,'$.usage.cacheReadTokens') IS NOT NULL)`;

// What the harness said, if it said anything. OpenCode reports per message and
// again on turn.done, so a turn total wins over the message costs it sums.
const REPORTED_COST = `COALESCE(
  NULLIF((SELECT SUM(json_extract(e.raw,'$.state.metrics.totalCostInUsd'))
          FROM events e WHERE e.session_id = s.id AND e.type = 'turn.done'), 0),
  (SELECT SUM(json_extract(e.raw,'$.cost'))
   FROM events e WHERE e.session_id = s.id AND e.type = 'model.message'),
  0)`;

// Tokens that went in, however the adapter reported them: rows written before
// cache was split out folded it into inputTokens, so summing all three keeps
// the number continuous across that change.
const TOKENS_IN = `COALESCE(json_extract(e.raw,'$.usage.inputTokens'),0)
  + COALESCE(json_extract(e.raw,'$.usage.cacheReadTokens'),0)
  + COALESCE(json_extract(e.raw,'$.usage.cacheWriteTokens'),0)`;

// Select the page before rolling up turns and events. Separate rollups avoid
// multiplying every turn by every event in the same session.
export function sessionSummaries(opts: SessionQuery = {}): Record<string, unknown>[] {
  const w = where(opts);
  const byScore = opts.sort === "score";
  const order = byScore ? "problem_score DESC, s.updated_at DESC" : "s.updated_at DESC";
  const rows = db
    .prepare(
      `
    WITH page AS (
      SELECT s.id, s.source${byScore ? `, ${PROBLEM_SCORE} AS problem_score` : ""}
      FROM sessions s
      ${w.sql}
      ORDER BY ${order}
      ${opts.limit ? "LIMIT @limit" : ""}
    ),
    turn_rollup AS (
      SELECT t.session_id,
        COUNT(*) AS turn_count,
        COUNT(CASE WHEN t.status = 'error' THEN 1 END) AS error_turns,
        MAX(t.status = 'running') AS running,
        SUM(CASE WHEN t.completed_at IS NOT NULL
          THEN strftime('%s', t.completed_at) - strftime('%s', t.created_at) END) AS total_seconds
      FROM turns t JOIN page p ON p.id = t.session_id
      GROUP BY t.session_id
    ),
    event_rollup AS (
      SELECT e.session_id,
        COUNT(CASE WHEN e.type = 'tool.response' THEN 1 END) AS tool_calls,
        COUNT(CASE WHEN ${TOOL_ERROR} THEN 1 END) AS tool_errors,
        COUNT(CASE WHEN e.type = 'tool.response' AND ${DENIED} THEN 1 END) AS tool_denials,
        COUNT(CASE WHEN e.type = 'thread.created' THEN 1 END) AS subagents,
        SUM(CASE WHEN e.type = 'model.message' THEN ${TOKENS_IN} END) AS input_tokens,
        SUM(CASE WHEN e.type = 'model.message' THEN json_extract(e.raw,'$.usage.outputTokens') END) AS output_tokens
      FROM events e JOIN page s ON s.id = e.session_id
      GROUP BY e.session_id
    )
    SELECT s.*,
      COALESCE(tr.turn_count, 0) AS turn_count,
      COALESCE(tr.error_turns, 0) AS error_turns,
      tr.running AS running,
      (SELECT t.status FROM turns t WHERE t.session_id = s.id ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS latest_turn_status,
      -- A turn paused on approval reports status 'done'; only the newest turn's
      -- pending actions are still actionable (a resolution creates a new turn).
      (SELECT t.pending_actions FROM turns t WHERE t.session_id = s.id ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS pending_approvals,
      (SELECT e.created_at FROM events e
       WHERE e.session_id = s.id AND e.type = 'tool.approval_required'
       AND e.turn_id = (SELECT t2.id FROM turns t2 WHERE t2.session_id = s.id AND t2.pending_actions > 0 ORDER BY t2.created_at DESC, t2.id DESC LIMIT 1)
       ORDER BY e.created_at ASC LIMIT 1) AS approval_since,
      COALESCE(er.tool_calls, 0) AS tool_calls,
      COALESCE(er.tool_errors, 0) AS tool_errors,
      COALESCE(er.tool_denials, 0) AS tool_denials,
      COALESCE(er.subagents, 0) AS subagents,
      er.input_tokens AS input_tokens,
      er.output_tokens AS output_tokens,
      tr.total_seconds AS total_seconds,
      ${byScore ? "p.problem_score" : PROBLEM_SCORE} AS problem_score,
      ${REPORTED_COST} AS reported_cost_usd,
      COALESCE(${COMPUTED_COST}, 0) AS estimated_cost_usd
    FROM page p
    JOIN sessions s ON s.id = p.id
    LEFT JOIN turn_rollup tr ON tr.session_id = s.id
    LEFT JOIN event_rollup er ON er.session_id = s.id
    ORDER BY ${order}
  `,
    )
    .all({ like: w.like, ...(opts.limit ? { limit: opts.limit } : {}) }) as Record<string, unknown>[];
  const watches = mrWatchesForSessions(rows.map((row) => String(row.id)));
  return rows.map<Record<string, unknown>>((row) => ({
    ...row,
    ...codingStateFor(row),
    mr: watches.get(String(row.id)) ?? null,
  }));
}

// The header stats cover the whole fleet, so they are aggregates rather than a
// sum over the page the table happens to be showing.
export function fleetTotals() {
  const one = (sql: string) => (db.prepare(sql).get() as { n: number | null }).n ?? 0;
  return {
    sessions: one(`SELECT COUNT(*) n FROM sessions`),
    errors: one(`SELECT COUNT(DISTINCT session_id) n FROM turns WHERE status = 'error'`),
    toolErrors: one(`SELECT COUNT(DISTINCT e.session_id) n FROM events e JOIN sessions s ON s.id = e.session_id WHERE ${TOOL_ERROR}`),
    approvals: one(`SELECT COUNT(*) n FROM sessions s WHERE ${MATCH.approval}`),
    tools: one(`SELECT COUNT(*) n FROM events WHERE type = 'tool.response'`),
    tokens: one(`SELECT SUM(${TOKENS_IN}) + SUM(COALESCE(json_extract(e.raw,'$.usage.outputTokens'),0)) n
      FROM events e WHERE e.type = 'model.message'`),
  };
}

// One pass per series for the Prometheus endpoint. Grouped by source, agent and
// model only: labelling by session or turn would make the cardinality unbounded.
// Reuses TOOL_ERROR/DENIED so a tool error counts the same here as in the UI.
export function fleetMetrics() {
  const rows = <T>(sql: string) => db.prepare(sql).all() as T[];
  return {
    sessions: rows<{ source: string; agent: string; n: number }>(
      `SELECT source, COALESCE(agent_name,'?') agent, COUNT(*) n FROM sessions GROUP BY source, agent`,
    ),
    turns: rows<{ source: string; agent: string; n: number; errors: number; running: number }>(`
      SELECT s.source, COALESCE(s.agent_name,'?') agent, COUNT(*) n,
        SUM(t.status = 'error') errors, SUM(t.status = 'running') running
      FROM turns t JOIN sessions s ON s.id = t.session_id GROUP BY s.source, agent`),
    tools: rows<{ source: string; agent: string; total: number; errors: number; denied: number }>(`
      SELECT s.source, COALESCE(s.agent_name,'?') agent, COUNT(*) total,
        SUM(CASE WHEN ${TOOL_ERROR} THEN 1 ELSE 0 END) errors,
        SUM(CASE WHEN ${DENIED} THEN 1 ELSE 0 END) denied
      FROM events e JOIN sessions s ON s.id = e.session_id
      WHERE e.type = 'tool.response' GROUP BY s.source, agent`),
    // Split out for Grafana, since cache reads are most of the volume and a
    // fraction of the price.
    tokens: rows<{ source: string; agent: string; model: string; input: number; output: number; cache_read: number; cache_write: number }>(`
      SELECT s.source, COALESCE(s.agent_name,'?') agent,
        COALESCE(json_extract(e.raw,'$.model'),'unknown') model,
        COALESCE(SUM(json_extract(e.raw,'$.usage.inputTokens')), 0) input,
        COALESCE(SUM(json_extract(e.raw,'$.usage.outputTokens')), 0) output,
        COALESCE(SUM(json_extract(e.raw,'$.usage.cacheReadTokens')), 0) cache_read,
        COALESCE(SUM(json_extract(e.raw,'$.usage.cacheWriteTokens')), 0) cache_write
      FROM events e JOIN sessions s ON s.id = e.session_id
      WHERE e.type = 'model.message' GROUP BY s.source, agent, model`),
    // OpenCode reports cost twice, per message and again summed on turn.done, so
    // a session takes its turn totals when it has them and its message costs
    // otherwise. Only what a harness reports is counted; nothing is priced here.
    // Reported and estimated are separate series: one is what the harness
    // charged, the other is tokens times a published price, and conflating them
    // would hide which is which.
    cost: rows<{ source: string; agent: string; reported: number; estimated: number }>(`
      SELECT source, agent, SUM(reported) reported, SUM(estimated) estimated FROM (
        SELECT s.source source, COALESCE(s.agent_name,'?') agent,
          ${REPORTED_COST} reported,
          CASE WHEN ${REPORTED_COST} > 0 THEN 0 ELSE COALESCE(${COMPUTED_COST}, 0) END estimated
        FROM sessions s
      ) GROUP BY source, agent`),
    approvals: rows<{ source: string; n: number }>(
      `SELECT source, COUNT(*) n FROM sessions s WHERE ${MATCH.approval} GROUP BY source`,
    ),
    // Cumulative bucket counts, which is the shape a Prometheus histogram wants.
    duration: rows<{ source: string; le1: number; le5: number; le15: number; le60: number; le300: number; total: number; sum: number }>(`
      SELECT s.source,
        SUM(d <= 1) le1, SUM(d <= 5) le5, SUM(d <= 15) le15, SUM(d <= 60) le60, SUM(d <= 300) le300,
        COUNT(*) total, COALESCE(SUM(d), 0) sum
      FROM (SELECT session_id, strftime('%s', completed_at) - strftime('%s', created_at) d
            FROM turns WHERE completed_at IS NOT NULL) x
      JOIN sessions s ON s.id = x.session_id GROUP BY s.source`),
  };
}

export function sessionTrace(sessionId: string, throughSeq?: number) {
  const session = db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(sessionId);
  const turns = db
    .prepare(`SELECT * FROM turns WHERE session_id = ? ORDER BY created_at`)
    .all(sessionId);
  const events = (throughSeq === undefined
    ? db.prepare(`SELECT id, turn_id, thread_id, type, created_at, raw FROM events WHERE session_id = ? ORDER BY created_at IS NULL, created_at, id`).all(sessionId)
    : db.prepare(`SELECT id, turn_id, thread_id, type, created_at, raw FROM events WHERE session_id = ? AND seq <= ? ORDER BY created_at IS NULL, created_at, id`).all(sessionId, throughSeq)) as { id: string; turn_id: string; thread_id: string | null; type: string; created_at: string | null; raw: string }[];
  // Order by created_at like the ingest fetch, id as tie-breaker (ids are
  // time-sortable ULIDs today, but that is not part of the API contract).
  // Untimestamped events sort last instead of jumping to the front.
  return {
    session,
    turns,
    events: events.map((e) => ({ ...e, raw: JSON.parse(e.raw) })),
    retries: sessionRetries(sessionId, throughSeq),
  };
}

// Selects only the fields retry detection needs, so large tool output is never
// parsed, and computes failure with TOOL_ERROR so it matches the rest of the UI.
export function sessionToolRows(sessionId: string, throughSeq?: number): ToolRow[] {
  const revision = throughSeq === undefined ? "" : " AND e.seq <= ?";
  const params = throughSeq === undefined ? [sessionId] : [sessionId, throughSeq];
  return db
    .prepare(
      `SELECT e.type, e.thread_id, e.created_at,
        json_extract(e.raw,'$.toolCalls') AS calls,
        json_extract(e.raw,'$.toolCallId') AS call_id,
        CASE WHEN ${TOOL_ERROR} THEN 1 ELSE 0 END AS failed,
        CASE WHEN e.type = 'tool.response' AND ${DENIED} THEN 1 ELSE 0 END AS declined
      FROM events e JOIN sessions s ON s.id = e.session_id
      WHERE e.session_id = ? AND e.type IN ('model.message', 'tool.response')${revision}
      ORDER BY e.created_at IS NULL, e.created_at, e.id`,
    )
    .all(...params) as ToolRow[];
}

export function retryCandidateSessions(since: string): string[] {
  return (db.prepare(`SELECT s.id FROM sessions s WHERE s.updated_at >= ? AND ${MATCH.toolErrors}`).all(since) as { id: string }[]).map(
    (r) => r.id,
  );
}

export function agentSummaries() {
  return db
    .prepare(
      `
    SELECT agent_name,
      COUNT(*) AS sessions,
      SUM((SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id AND t.status='error') > 0) AS sessions_with_errors,
      SUM((SELECT COUNT(*) FROM events e WHERE e.session_id = s.id AND ${TOOL_ERROR}) > 0) AS sessions_with_tool_errors
    FROM sessions s GROUP BY agent_name ORDER BY sessions DESC
  `,
    )
    .all();
}
