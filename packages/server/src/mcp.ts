import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { hostName, isLoopback } from "./host.js";
import { agentSummaries, db, sessionTrace } from "./db.js";
import { fleetRetries } from "./retries.js";
import { fleetSnapshots, investigationById, readSnapshot } from "./investigations.js";
import { maskText } from "./redact-secrets.js";
import { FAILURE_CODES } from "./failure-codes.js";
import { evidenceTexts, MIN_EVIDENCE_QUOTE_LENGTH, normalizeEvidenceQuote, quoteInTexts } from "./trace-evidence.js";

export { FAILURE_CODES } from "./failure-codes.js";

const codeEnum = z.enum(Object.keys(FAILURE_CODES) as [keyof typeof FAILURE_CODES]);
const snapshotRequiredError = () => ({
  isError: true,
  content: [{ type: "text" as const, text: "A pinned snapshot_id is required for this evaluation." }],
});

// Each event of the session as normalized JSON text, from its pinned snapshot
// when one is cited; undefined when the snapshot belongs to another session.
// JSON text, not just string values: the trace tools show tool arguments as
// JSON, so a quote can include keys and the quotes around a value.
function traceTexts(sessionId: string, snapshotId?: string): string[] | undefined {
  if (snapshotId !== undefined) {
    const pinned = readSnapshot(snapshotId);
    if (!pinned || pinned.session_id !== sessionId) return undefined;
    return evidenceTexts(pinned.snapshot.events);
  }
  const rows = db.prepare(`SELECT raw FROM events WHERE session_id = ?`).all(sessionId) as { raw: string }[];
  return rows.map((r) => normalizeEvidenceQuote(r.raw));
}

export type McpOptions = { requireSnapshot?: boolean; reportOnly?: boolean };

// MCP tools the investigator agent uses to inspect the fleet.
export function buildMcp(options: McpOptions = {}) {
  const mcp = new McpServer({ name: "agentlens", version: "0.1.0" });

  mcp.registerTool(
    "list_problem_sessions",
    {
      description:
        "List sessions ranked by how much they look like they went wrong: failed turns, repeated tool failures, long stalls, and unusual numbers of tool calls per turn. Worst first. Start an investigation here.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      // Ranked in SQL rather than filtered on thresholds, so this really is
      // worst first; a session with nothing wrong scores zero and is dropped.
      return { content: [{ type: "text", text: JSON.stringify(fleetSnapshots(), null, 1) }] };
    },
  );

  mcp.registerTool(
    "get_session_trace",
    {
      description:
        "Full trace for one session: turns with status/duration/errors, and per-event log. When list_problem_sessions or the user supplies snapshot_id, pass it to read the pinned sanitized evidence.",
      inputSchema: { session_id: z.string(), snapshot_id: z.string().min(1).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ session_id, snapshot_id }) => {
      if (options.requireSnapshot && !snapshot_id) return snapshotRequiredError();
      const pinned = snapshot_id ? readSnapshot(snapshot_id) : undefined;
      if (snapshot_id && (!pinned || pinned.session_id !== session_id)) {
        return { isError: true, content: [{ type: "text", text: "Snapshot not found for this session." }] };
      }
      const t = pinned?.snapshot ?? sessionTrace(session_id);
      const compact = {
        session: t.session,
        turns: t.turns,
        events: t.events.map((e: any) => {
          const raw = e.raw;
          return {
            type: e.type,
            at: e.created_at,
            thread: e.thread_id,
            content: typeof raw.content === "string" ? raw.content.slice(0, 800) : raw.content,
            toolCalls: raw.toolCalls?.map((c: any) => ({
              name: c.function?.name ?? c.toolInfo?.name,
              args: JSON.stringify(c.function?.arguments ?? "").slice(0, 400),
            })),
            usage: raw.usage,
            state: raw.state,
            error: raw.state?.message,
          };
        }),
        retries: t.retries,
      };
      return { content: [{ type: "text", text: JSON.stringify(compact, null, 1) }] };
    },
  );

  mcp.registerTool(
    "get_fleet_metrics",
    {
      description: "Per-agent aggregates: session counts and how many sessions had errors.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => ({
      content: [{ type: "text", text: JSON.stringify(agentSummaries(), null, 1) }],
    }),
  );

  mcp.registerTool(
    "list_tool_retries",
    {
      description:
        "Tools that failed and were retried, per tool and MCP server, most blind retries (sameArgs) first. sameArgs counts blind retries with identical arguments; recovered counts retries that then worked.",
      inputSchema: { days: z.number().int().min(1).max(90).default(7) },
      annotations: { readOnlyHint: true },
    },
    async ({ days }) => ({
      content: [
        { type: "text", text: JSON.stringify(fleetRetries(new Date(Date.now() - days * 86400e3).toISOString()), null, 1) },
      ],
    }),
  );

  mcp.registerTool(
    "export_trace_json",
    {
      description:
        "Export a session's raw event log as JSON, for deeper analysis in the sandbox. Pass snapshot_id when supplied to export the pinned sanitized evidence.",
      inputSchema: { session_id: z.string(), snapshot_id: z.string().min(1).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ session_id, snapshot_id }) => {
      if (options.requireSnapshot && !snapshot_id) return snapshotRequiredError();
      const pinned = snapshot_id ? readSnapshot(snapshot_id) : undefined;
      if (snapshot_id && (!pinned || pinned.session_id !== session_id)) {
        return { isError: true, content: [{ type: "text", text: "Snapshot not found for this session." }] };
      }
      const events = pinned
        ? pinned.snapshot.events.map((e: any) => JSON.stringify(e.raw))
        : (db.prepare(`SELECT raw FROM events WHERE session_id = ? ORDER BY created_at IS NULL, created_at, id`).all(session_id) as { raw: string }[]).map((e) => e.raw);
      return {
        content: [{ type: "text", text: `[${events.join(",")}]` }],
      };
    },
  );

  // The human approval gate for this tool is enforced by TrueForge via
  // require_approval_for_tools in the investigator manifest (seed.ts); the
  // annotation below only describes the tool.
  mcp.registerTool(
    "publish_incident_report",
    {
      description:
        "Publish the final incident report to the AgentLens dashboard. This is a write action and requires human approval. " +
        "Pass investigation_id when the request supplies one; repeated publication is idempotent. " +
        "codes: one entry per failure seen, naming the session it happened in. " +
        Object.entries(FAILURE_CODES).map(([k, v]) => `${k}: ${v}`).join("; ") + ". " +
        "evidence: at least one quote per tagged session, copied exactly from that session's trace " +
        "(message text, tool arguments or output, or an error), with the snapshot_id you read it from. " +
        "Each quote is checked against the stored trace, and a report with a quote that is not there is rejected.",
      inputSchema: {
        title: z.string(),
        body: z.string(),
        codes: z.array(z.object({ session_id: z.string(), code: codeEnum })).min(1),
        evidence: z
          .array(z.object({ session_id: z.string(), quote: z.string().min(MIN_EVIDENCE_QUOTE_LENGTH).max(240), snapshot_id: z.string().min(1).optional() }))
          .min(1),
        investigation_id: z.string().min(1).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ title, body, codes, evidence, investigation_id }) => {
      if (options.reportOnly) {
        return { isError: true, content: [{ type: "text", text: "Report publication is disabled during synthetic evaluation." }] };
      }
      title = maskText(title);
      body = maskText(body);
      // Codes are counted per agent through their session, so a made-up id
      // would silently skew those counts.
      const known = db.prepare(`SELECT 1 FROM sessions WHERE id = ?`);
      const tagged = [...new Set(codes.map((c) => c.session_id))];
      const unknown = tagged.filter((id) => !known.get(id));
      if (unknown.length) {
        return { isError: true, content: [{ type: "text", text: `Unknown session ids: ${unknown.join(", ")}` }] };
      }
      if (investigation_id && !investigationById(investigation_id)) {
        return { isError: true, content: [{ type: "text", text: "Unknown investigation_id." }] };
      }
      // A failure tag must rest on text the trace really contains, so each
      // tagged session needs a quote and every quote must be found where cited.
      const quotes = evidence.map((e) => ({ ...e, quote: maskText(e.quote) }));
      const uncited = tagged.filter((id) => !quotes.some((q) => q.session_id === id));
      const traces = new Map<string, string[] | undefined>();
      const notFound = quotes.filter((q) => {
        const key = `${q.session_id}\0${q.snapshot_id ?? ""}`;
        if (!traces.has(key)) traces.set(key, traceTexts(q.session_id, q.snapshot_id));
        // Escapes and whitespace normalize away, and every text includes "".
        return !quoteInTexts(traces.get(key) ?? [], q.quote);
      });
      if (uncited.length || notFound.length) {
        const problems = [
          ...uncited.map((id) => `no quote for tagged session ${id}`),
          ...notFound.map((q) => `not found in ${q.session_id}${q.snapshot_id ? ` (snapshot ${q.snapshot_id})` : ""}: "${q.quote}"`),
        ];
        return { isError: true, content: [{ type: "text", text: `Evidence rejected; copy quotes exactly from the cited trace.\n${problems.join("\n")}` }] };
      }
      // Sorted like the codes, so a retry that reorders its evidence still deduplicates.
      const lines = [...new Set(quotes.map((q) => `- ${q.session_id}: "${q.quote}"`))].sort();
      body += `\n\nEvidence (each quote found in the cited trace):\n${lines.join("\n")}`;
      const canonicalCodes = [...new Set(codes.map((c) => `${c.session_id}\0${c.code}`))].sort();
      const contentKey = createHash("sha256").update(JSON.stringify({ title, body, codes: canonicalCodes })).digest("hex");
      const dedupeKey = investigation_id ? `investigation:${investigation_id}` : `content:${contentKey}`;
      const existing = db.prepare(`SELECT report_id FROM report_keys WHERE dedupe_key = ?`).get(dedupeKey) as { report_id: number } | undefined;
      if (existing) {
        return { content: [{ type: "text", text: `Report already published (id ${existing.report_id}).` }] };
      }
      db.transaction(() => {
        const { lastInsertRowid } = db.prepare(`INSERT INTO reports (title, body) VALUES (?, ?)`).run(title, body);
        const tag = db.prepare(`INSERT OR IGNORE INTO report_codes (report_id, session_id, code) VALUES (?, ?, ?)`);
        for (const c of codes) tag.run(lastInsertRowid, c.session_id, c.code);
        db.prepare(`INSERT INTO report_keys (dedupe_key, report_id, investigation_id) VALUES (?, ?, ?)`)
          .run(dedupeKey, lastInsertRowid, investigation_id ?? null);
      })();
      return { content: [{ type: "text", text: "Report published to dashboard." }] };
    },
  );

  return mcp;
}

export function startMcpServer(port = 8791, options: McpOptions = {}) {
  const maxBodyBytes = 1_000_000;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
      res.writeHead(405).end();
      return;
    }
    // DNS rebinding: a web page whose name resolves to 127.0.0.1 could read
    // every trace here, since these tools have no other check.
    if (!isLoopback(hostName(req.headers.host ?? "") ?? "")) {
      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "bad host" }));
      return;
    }
    // Stateless mode: fresh server+transport per request, per the SDK's own
    // pattern - Protocol.connect() throws if a server instance is reused
    // across transports, so a hoisted singleton would break concurrent calls.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => transport.close());
    // Parse the body first: malformed JSON is a client error (400), while
    // connect/handle failures are server errors (500).
    let body: unknown;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > maxBodyBytes) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "request body too large" }));
          return;
        }
        chunks.push(chunk as Buffer);
      }
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad request" }));
      return;
    }
    try {
      await buildMcp(options).connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      console.error("mcp:", (err as Error).message);
      // Respond instead of dying with an unhandled rejection.
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "internal error" }));
    }
  });
  // Loopback only: the MCP tools have no auth, so binding to all interfaces
  // would expose session traces and the report-write tool to the LAN.
  server.on("error", (err: NodeJS.ErrnoException) => {
    // Usually a second AgentLens on the same machine. Say which port, and stop.
    console.error(
      err.code === "EADDRINUSE"
        ? `mcp port ${port} is already in use; set MCP_PORT to something else`
        : `mcp: ${err.message}`,
    );
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () =>
    console.log(`agentlens mcp on http://localhost:${port}/mcp`),
  );
  return server;
}
