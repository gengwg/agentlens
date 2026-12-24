import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { agentSummaries, db, fleetTotals, sessionCount, sessionSource, sessionSummaries, sessionTrace } from "./db.js";
import type { SessionQuery } from "./db.js";
import { closeTurn, ensureSession, openTurn, putEvent, touch } from "./sources/emit.js";
import { renderMetrics } from "./metrics.js";
import { hostName, isLoopback } from "./host.js";
import { gitlabWatcher } from "./mr-watcher.js";
import { MrWatchConflictError } from "./gitlab-watch.js";
import { fleetRetries } from "./retries.js";
import { active } from "./sources/index.js";
import { client, trueforgeOk } from "./sources/trueforge.js";
import { launchInvestigation } from "./investigations.js";

export function assertApiAccessConfigured() {
  const bind = process.env.AGENTLENS_HOST ?? "127.0.0.1";
  if (!isLoopback(bind) && !process.env.AGENTLENS_TOKEN)
    throw new Error("AGENTLENS_TOKEN is required when AGENTLENS_HOST is not loopback");
}

export const app = new Hono();
app.use("*", async (c, next) => {
  const bind = process.env.AGENTLENS_HOST ?? "127.0.0.1";
  const allowedHosts = new Set(["127.0.0.1", "localhost", "::1", hostName(bind) ?? bind.toLowerCase()]);
  const host = c.req.header("host");
  if (host) {
    const name = hostName(host);
    if (!name || !allowedHosts.has(name)) return c.json({ error: "bad host" }, 403);
  }
  const token = process.env.AGENTLENS_TOKEN;
  if (!isLoopback(bind) && (!token || c.req.header("authorization") !== `Bearer ${token}`))
    return c.text("unauthorized", 401);
  await next();
});

// Local demo tool: only the dashboard (and same-origin/non-browser clients,
// which send no Origin) may call the API cross-origin.
const ALLOWED_ORIGINS = (process.env.AGENTLENS_CORS_ORIGIN ?? "http://localhost:5173")
  .split(",")
  .map((o) => o.trim());
app.use("*", cors({ origin: (o) => (ALLOWED_ORIGINS.includes(o) ? o : null) }));
// CORS only hides the reply. A page may post any other content type here without
// a preflight, so without this check any website could write to the store.
app.use("*", async (c, next) => {
  const type = c.req.header("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (c.req.method === "POST" && type !== "application/json") return c.json({ error: "content-type must be application/json" }, 415);
  await next();
});

app.get("/api/agents", (c) => c.json(agentSummaries()));
app.get("/api/reports", (c) => {
  const rows = db
    .prepare(
      `SELECT r.*, (SELECT json_group_array(json_object('session_id', session_id, 'code', code))
         FROM report_codes WHERE report_id = r.id) AS codes
       FROM reports r ORDER BY r.id DESC`,
    )
    .all() as any[];
  return c.json(rows.map((r) => ({ ...r, codes: JSON.parse(r.codes) })));
});
app.get("/api/sessions", (c) => {
  const q = c.req.query("q")?.slice(0, 100) ?? "";
  const filter = c.req.query("filter") as SessionQuery["filter"];
  // A page by default; the table asks for more only when someone scrolls past it.
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 200, 1), 2000);
  const sort = c.req.query("sort") === "score" ? "score" : "recent";
  const opts: SessionQuery = { q, filter, limit, sort };
  return c.json({ sessions: sessionSummaries(opts), total: sessionCount(opts) });
});
app.get("/api/stats", (c) => c.json(fleetTotals()));

// Register the current MR head explicitly. GitLab is read-only; watch state is
// stored locally and terminal/timeout/head-change states all stop the poller.
app.post("/api/mr-watches", async (c) => {
  const body = await c.req.json().catch(() => null) as any;
  const sessionId = typeof body?.session_id === "string" ? body.session_id : "";
  const project = typeof body?.project === "string" ? body.project.slice(0, 200) : "";
  const iid = Number(body?.mr_iid);
  if (!sessionId) return c.json({ error: "session_id is required" }, 400);
  if (!/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/i.test(project))
    return c.json({ error: "project must be a GitLab path such as group/project" }, 400);
  if (!Number.isInteger(iid) || iid <= 0) return c.json({ error: "mr_iid must be a positive integer" }, 400);
  if (!sessionSource.get(sessionId)) return c.json({ error: "session not found" }, 404);
  try {
    return c.json(await gitlabWatcher.register({ session_id: sessionId, project, mr_iid: iid }));
  } catch (err) {
    return c.json({ error: (err as Error).message }, err instanceof MrWatchConflictError ? 409 : 502);
  }
});

app.get("/api/retries", (c) => {
  const n = Math.trunc(Number(c.req.query("days") || 7));
  const days = Number.isFinite(n) ? Math.min(Math.max(n, 1), 90) : 7;
  return c.json(fleetRetries(new Date(Date.now() - days * 86400e3).toISOString()));
});
// For Prometheus to scrape; Grafana draws the charts (README "Send it to Grafana").
app.get("/metrics", (c) => c.text(renderMetrics(), 200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" }));
app.get("/api/sessions/:id", (c) => c.json(sessionTrace(c.req.param("id"))));
app.get("/api/sources", (c) => c.json(active.map((s) => ({ name: s.name, ...s.status() }))));

class IngestConflict extends Error {}
const eventSession = db.prepare(`SELECT session_id FROM events WHERE id = ?`);
const turnOwner = db.prepare(`
  SELECT t.session_id, s.source FROM turns t JOIN sessions s ON s.id = t.session_id WHERE t.id = ?
`);

function checkIngestSource(sessionId: string, source: string, id: string) {
  const owner = sessionSource.get(sessionId) as { source: string } | undefined;
  if (owner && owner.source !== source) throw new IngestConflict(`${id}: session belongs to ${owner.source}`);
  return owner;
}

// Generic ingest for harnesses without a file adapter: any client posts
// sessions, turns, and events already in the normalized vocabulary. Idempotent
// by id within one source, so shippers can resend without rewriting others.
app.post("/api/ingest", bodyLimit({
  maxSize: 2 * 1024 * 1024,
  onError: (c) => c.json({ error: "request body too large" }, 413),
}), async (c) => {
  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const source = typeof body?.source === "string" && /^[a-z0-9_.-]{1,32}$/i.test(body.source) ? body.source : null;
  if (!source) return c.json({ error: "source is required: 1-32 characters from letters, digits, - _ ." }, 400);
  const sessions: any[] = body.sessions ?? [];
  const turns: any[] = body.turns ?? [];
  const events: any[] = body.events ?? [];
  const bad = [...sessions, ...turns, ...events].find((x) => !x || typeof x.id !== "string" || !x.id);
  if (bad !== undefined) return c.json({ error: "every session, turn, and event needs a string id" }, 400);
  try {
    db.transaction(() => {
      for (const s of sessions) {
        checkIngestSource(s.id, source, `session ${s.id}`);
        ensureSession({ id: s.id, source, agent_name: String(s.agent_name ?? source).slice(0, 200), title: s.title ?? null,
          created_at: s.created_at ?? new Date().toISOString(), updated_at: s.updated_at,
          branch: typeof s.branch === "string" ? s.branch.slice(0, 200) : null });
        if (s.updated_at) touch(s.id, s.updated_at);
      }
      for (const t of turns) {
        if (typeof t.session_id !== "string") throw new Error(`turn ${t.id}: session_id is required`);
        const existing = turnOwner.get(t.id) as { session_id: string; source: string } | undefined;
        if (existing && existing.source !== source) throw new IngestConflict(`turn ${t.id}: session belongs to ${existing.source}`);
        if (existing && existing.session_id !== t.session_id)
          throw new IngestConflict(`turn ${t.id} already belongs to another session`);
        if (!checkIngestSource(t.session_id, source, `turn ${t.id}`)) throw new Error(`turn ${t.id}: session not found`);
        openTurn(t.id, t.session_id, t.created_at ?? new Date().toISOString());
        if (t.status && t.status !== "running") closeTurn(t.id, String(t.status), t.completed_at ?? null, t.error ?? null);
      }
      for (const e of events) {
        if (typeof e.session_id !== "string" || typeof e.turn_id !== "string" || typeof e.type !== "string")
          throw new Error(`event ${e.id}: session_id, turn_id and type are required`);
        const existing = eventSession.get(e.id) as { session_id: string } | undefined;
        if (existing && existing.session_id !== e.session_id)
          throw new IngestConflict(`event ${e.id} already belongs to another session`);
        if (!checkIngestSource(e.session_id, source, `event ${e.id}`)) throw new Error(`event ${e.id}: session not found`);
        putEvent({ id: e.id, session_id: e.session_id, turn_id: e.turn_id, thread_id: e.thread_id ?? null, type: e.type,
          created_at: e.created_at ?? null, raw: e.raw ?? {} });
        if (e.created_at) touch(e.session_id, e.created_at);
      }
    })();
  } catch (err) {
    return c.json({ error: (err as Error).message }, err instanceof IngestConflict ? 409 : 400);
  }
  return c.json({ sessions: sessions.length, turns: turns.length, events: events.length });
});

const isTrueforge = (id: string) =>
  (sessionSource.get(id) as { source: string } | undefined)?.source === "trueforge";

// Live tail: proxy TrueForge's per-turn SSE stream to the browser. Other
// sources have no push API; the dashboard's poll covers them. Not gated on
// trueforgeOk(): a 404 is fatal for EventSource, a failed subscribe is not.
app.get("/api/sessions/:id/turns/:turnId/live", (c) => {
  if (!isTrueforge(c.req.param("id"))) return c.json({ error: "live tail is TrueForge-only" }, 404);
  return streamSSE(c, async (stream) => {
    const events = await client.sessions.subscribeToTurn(
      c.req.param("id"),
      c.req.param("turnId"),
    );
    for await (const ev of events) {
      await stream.writeSSE({ data: JSON.stringify(ev) });
      if ((ev as any).type === "turn.done") break;
    }
  });
});

// Kick off the investigator agent on a suspect session, or reuse the launch
// already made for that session/fleet revision.
app.post("/api/investigate", async (c) => {
  if (!trueforgeOk()) return c.json({ error: "TrueForge not reachable" }, 503);
  const { session_id } = await c.req.json().catch(() => ({}) as any);
  if (session_id && !sessionSource.get(session_id)) return c.json({ error: "session not found" }, 404);
  const result = await launchInvestigation(session_id ? "session" : "fleet", session_id || undefined, client);
  return c.json(result);
});

// Approve or deny the investigator's pending tool call (human-in-the-loop gate).
app.post("/api/sessions/:id/approve", async (c) => {
  if (!isTrueforge(c.req.param("id"))) return c.json({ error: "approval is TrueForge-only" }, 404);
  if (!trueforgeOk()) return c.json({ error: "TrueForge not reachable" }, 503);
  let body: { tool_call_id?: string; thread_id?: string; allow?: boolean };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (!body?.tool_call_id) return c.json({ error: "tool_call_id is required" }, 400);
  const { data: turn } = await client.sessions.createTurn(c.req.param("id"), {
    input: [
      {
        type: "user.tool_approval",
        toolCallId: body.tool_call_id,
        threadId: body.thread_id ?? "main",
        approval: { status: body.allow === true ? "allow" : "deny" },
      },
    ],
  });
  return c.json({ turn_id: turn.id });
});
