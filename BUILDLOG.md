# Build log

Raw material for the hackathon blog post. One entry per milestone.

## 2026-08-29 — Kickoff

Idea: agent observability for companies running TrueForge agents, inspired by
the deepseek-harness trace UI. A passive dashboard alone would not score on the
"best use of harness" criteria, so the plan pairs it with an investigator agent
built on TrueForge that diagnoses bad sessions via MCP tools, subagents,
sandbox, and approvals.

Scaffolded repo, wrote CLAUDE.md with the TrueForge SDK cheat sheet.

## 2026-08-29 — End-to-end working

Collector polls TrueForge (sessions -> turns -> events) into SQLite; dashboard
shows fleet stats, a session table, and a per-session trace view (timeline lanes
for input/model/tools plus a transcript with subagent threads indented). The
investigator agent runs the full loop: list_problem_sessions -> two parallel
subagents each calling get_session_trace -> publish_incident_report paused on
the approval gate -> Allow publishes the report to the dashboard.

Surprises worth blogging:
- Turn event logs only exist for terminal turns; running turns must be streamed
  (`subscribeToTurn`). The collector stores completed turns, the UI live-tails
  running ones over an SSE proxy.
- A turn paused on approval reports `state.status: "done"` with the pending
  call in `requiredActions` - "done" does not mean finished.
- `tool.approval_required` events carry `toolCalls: [{id, sourceEventId}]` with
  no tool name; the UI resolves names from earlier assistant messages.
- MCP tool failures don't fail the turn. The error is nested inside
  `tool.response.content` as a JSON string, so "problem detection" has to look
  at tool payloads, not turn status.
- TrueForge's local sandbox silently degrades if `socat` is missing (bwrap and
  rg alone aren't enough); one apt install re-enables it.

## 2026-08-29 - Review rounds and submission

Shipped: demo video in docs/, Medium post, LinkedIn post, form submitted
(tracks: TrueForge, UI, LinkedIn post).

Then three review rounds hardened the code:
- Round 1 (external review): two real bugs fixed - the SSE live-tail tore down
  and reconnected every 2.5s because the React effect was keyed on the trace
  object the poller replaced each tick, and one failing session could starve
  the rest of a collector cycle. Also one crash found in the wild: malformed
  JSON to the MCP port killed the whole server via unhandled rejection.
- Several findings were declined as wrong: hoisting a singleton McpServer
  (the SDK throws on transport reuse - the "fix" would break concurrency),
  adding wildcard CORS to a localhost tool port (a security regression), and
  removing npm's own allowScripts field.
- Round 2: event ordering by created_at instead of relying on ULID ids, CORS
  pinned to the dashboard origin, MCP 400/500 split, keyboard-navigable rows,
  trace load errors surfaced. Follow-ups bounded the SSE auto-reconnect.

Lesson for the blog: LLM code review found real bugs and confidently proposed
harmful fixes in the same pass. Triage beats blind application.

## 2026-09-01 - Server test suite

Added 15 tests with `node:test` + tsx, no new dependencies: the SQL rollups in
`db.ts`, the Hono routes via `app.request()`, and the collector's turn-row
mapping. Tests point `AGENTLENS_DB` at `:memory:`, so each file gets a fresh
schema and the demo database is never touched.

The rollup queries were the reason to bother: three of their rules are invisible
from the call site and a refactor would break them silently - `pending_approvals`
reads only the newest turn, `tool_errors` matches a `{"error"%` prefix rather
than `%error%`, and `total_seconds` skips turns that never completed. Each now
has a test that fails if the SQL drifts.

One change to source: the duplicated turn-row literal in `ingestTurn` became an
exported `turnRow()`. It made the mapping testable and removed the copy that had
already drifted (one branch defaulted `status`, the other didn't). The suite also
runs the row through the real prepared statement, which is what would actually
break if a column and the object shape disagree.

Skipped the dashboard: testing `App.tsx` needs vitest + jsdom + testing-library,
three dependencies for the one surface we judge by looking at it.

## 2026-09-06 - Claude Code and OpenCode sources

What: the collector is now a loop over source adapters (`src/sources/`). Claude
Code is tailed from its JSONL transcripts with per-file byte cursors, OpenCode
is polled read-only from its SQLite database, TrueForge moved into an adapter
and became optional. Sessions carry a `source`; the UI shows it and only offers
Investigate/Approve/live tail when TrueForge is connected.

Why: the team uses several harnesses. Translating each into the event
vocabulary the store and trace view already understood (turn.created,
model.message, tool.response, thread.created, turn.done) was a fraction of the
work of making the store generic, and the investigator's MCP tools got the new
sessions for free.

Surprises:
- Claude Code splits one API message across several JSONL records (thinking,
  text, tool_use), each repeating the same usage. Counting per record inflated
  tokens 2-3x; usage now rides on the first rendered record of a message.
- Forked and resumed sessions copy the parent's history with identical record
  uuids. Event ids had to be namespaced by session or INSERT OR IGNORE silently
  dropped the whole fork.
- `promptId` is not unique per prompt; the prompt record's uuid is the turn id.
- Remote-control sessions flag real prompts `isMeta`, the same flag used for
  injected skill content. It now only suppresses a prompt while a turn is open,
  and model output with no open turn opens one rather than being dropped.
- OpenCode mutates message and part rows in place as a step runs, so its events
  are upserted and the cursor overlaps by 5s. A new prompt aborts the previous
  turn without a marker; the next prompt closes it.
- Killed processes leave turns running forever; a sweep closes turns idle for
  10 minutes on local sources.

## 2026-09-06 - dsh, an ingest API, and experimental adapters

What: a dsh adapter built against real logs, `POST /api/ingest` for any harness
that can speak JSON, and experimental adapters for Codex CLI, Gemini CLI, Roo
Code, and Cline written from their public formats with synthetic tests.

Why: a scan of the team's repos showed Claude Code, OpenCode, Roo Code, and
Cursor configs, with Gemini, Codex, Copilot, and Kimi mentioned. Only dsh had
logs on the build machine, so the ingest API is the escape hatch for the rest
and the first step toward a shared server.

Surprises:
- dsh appends one zstd frame per record. Node's zstd decoder (one-shot and
  streaming) returns only the first frame, so the adapter splits on frame
  magics and merges chunks that fail to decode.
- Gemini CLI rewrites the whole chat JSON; Roo Code keeps token usage in a
  separate ui_messages.json and, on the XML tool protocol, tool calls are
  markup inside the assistant text.
- Learned after shipping: Google stopped serving Gemini CLI to consumer plans
  on 2026-06-18 (enterprise licenses keep it) in favor of Antigravity CLI. The
  adapter stays for enterprise users and existing history; Antigravity needs a
  sample session before an adapter is worth writing.

## 2026-09-06 - Cursor Agent and Antigravity CLI

What: adapters for the Cursor Agent CLI (`~/.cursor/projects/*/agent-transcripts`)
and Antigravity CLI (`~/.gemini/antigravity-cli/brain/*/.system_generated/logs`),
both worked out from real sessions on a second machine, generated with one
prompt each in print mode.

Surprises:
- Cursor's transcript is sparse: user and assistant lines with tool_use blocks
  and a turn_ended status, but no timestamps, tool results, or usage. Only
  meta.json has start and end times, so event times are interpolated.
- Antigravity keeps the real conversation in a SQLite store of protobuf blobs,
  but also writes a readable JSONL transcript of steps (USER_INPUT,
  PLANNER_RESPONSE with tool_calls, GENERIC tool output). No usage either.
- Both CLIs refuse tools in headless mode without an explicit trust flag.

## 2026-09-06 - Splitting the error signal

What: the fleet header now shows "failed turns" and "tool errors" as separate
pills, each filtering the table; the red status dot means a failed turn only,
and a row shows its failed-tool count next to the tool total. Declined tools no
longer count as errors anywhere, and the investigator's list_problem_sessions
wants three or more tool errors before flagging a session on that alone.

Why: with any failed tool call counting, 98 of 187 local sessions were red, so
the number carried no information. Measuring the corpus showed 96 of those had
no failed turn at all, and the two most common "errors" were permission denials
and user rejections. Splitting the two signals leaves 4 sessions with failed
turns and 84 with real tool errors.

## 2026-09-06 - Published to npm

What: `packages/server` is now the publishable `@gengwg/agentlens`, compiled to
JavaScript with `tsc` and shipping the built dashboard next to it, exposed as an
`agentlens` binary. `npx @gengwg/agentlens` starts the whole thing.

Why: clone, install, start was three steps and a checkout nobody wanted. The
tool is for colleagues on other machines, so it had to be installable.

Notes: the compiled server looks for the dashboard next to itself first and
falls back to the monorepo path, so the same entry point serves both. The
tarball is 96 KB; `better-sqlite3` fetches its own native binary at install.

## 2026-09-06 - Gemini CLI writes JSONL, not JSON

Running Gemini CLI on a second machine to validate the adapter turned up two
things. It refuses individual accounts now (IneligibleTierError, migrate to
Antigravity), so the reply and token paths cannot be exercised at all. But the
failed run still wrote its chat file, which revealed the adapter was reading
the wrong format: current versions write session-*.jsonl, a header line plus
$set patch lines carrying the whole message array, not the single JSON document
the adapter expected. It now folds either shape into one document.

A test built from the real header also caught an ordering bug: turn.done shared
the final reply's timestamp and sorted ahead of it, so a trace ended before its
last message. The turn now ends at the session's last write.

## 2026-09-06 - A shared server that does not move transcripts

What: `agentlens ship --to <url>` posts session metadata from one machine to
another AgentLens, and `AGENTLENS_HOST` lets the receiver listen on a private
address. Content is dropped by the sender, not the receiver: prompts, replies,
tool output, tool arguments, error messages and titles never leave the machine.
Tool names, token counts, timings, statuses and error flags do.

Why: the fleet view answers most team questions (who is burning tokens, which
projects fail, how long turns take) without needing anyone's transcripts, and
sending company code to a VM is a decision nobody should make by accident.

Tested against a DigitalOcean box over a tailnet: 189 sessions, 2260 turns and
39466 events shipped, and a scan of the receiving database found zero content
characters. The only non-empty text was the literal "subagent" placeholder the
redactor writes for thread titles. Remote traces show the full shape, 266 rows
with tags, token counts and a timeline, and empty bodies.

The receiver still has no authentication, so it is private-network only.

## 2026-09-06 - Fitting the shared fleet table

Shipped sessions carry machine-qualified agent names and no titles, which made
the table 65px wider than its card and clipped the Updated column. The title
fallback now drops the machine prefix from the id (the Agent column already
names the machine), the agent cell truncates with a tooltip, and cell padding
lost 2px a side. Measured on the shared view: 1107px to 1042px, exactly the
card width.

## 2026-09-06 - The package shipped three copies of the dashboard

Publishing 0.6.0 revealed that the build script copied the freshly built web
assets into dist/web without clearing it first. Vite hashes filenames, so every
past bundle survived: six asset files where the page references two, 230 kB
instead of 101 kB. The copy now clears its target.

## 2026-09-06 - The shipper was resending whole histories

A review pass on the new shipper found it resending every event of any session
that changed, so an active session pushed its entire history every 60 seconds:
2074 events and 946 KB per pass on a real database. Events are append-only, so
only the ones written since the last watermark now travel, which is 32 events
and 30 KB for the same state. A first pass, which can be 17 MB, is chunked
rather than sent as one request, and a non-numeric --interval is rejected
instead of becoming setInterval(NaN).

Checked end to end into an empty receiver: 189 sessions, 2281 turns and 40048
events landed, no event without its turn, and a second pass shipped nothing.
The 11 turns the sender holds back are orphans with no session row, which the
dashboard never shows either.


## 2026-09-06 - "Append-only" was not true, and the shipper believed it

The previous entry's premise was wrong. Events are append-only for Claude Code,
which reads immutable JSONL, but not for OpenCode: it rewrites a message row in
place while a step streams, filling in token counts and tool calls, and keeps
the original timestamp. The session's updated_at moves to the completion time,
so the corrected event always sorted below the shipping watermark and never
travelled. The shared server kept whichever half-finished version happened to
ship first. The same reasoning failure dropped events whose harness timestamp
predates the watermark, which happens because created_at comes from the log,
not from insertion order.

Events now carry a seq column, bumped on every write, insert or update, and the
shipper keeps a cursor on it; the timestamp cursor still decides which sessions
and turns resend, since those genuinely mutate. An event rewritten in place now
ships again with the same timestamp, verified against a real database: the
rewritten row landed at the receiver with its corrected token count. A full
pass into an empty receiver moved 189 sessions, 2286 turns and 40212 events,
none missing a turn or session, and the only strings that crossed were the two
placeholders the redactor writes. Two smaller ones from the same review: a pass
is now many requests, so a slow one no longer overlaps the next tick on the
same cursor, and --interval has an upper bound, since anything past ~24 days
overflows Node's timer and clamps to 1 ms.

## 2026-09-06 - A second machine, and the fleet view stopped scaling

Started a shipper on a second machine to test the shared server with more than
one host in it. The first pass moved 2912 sessions, 5692 turns and 90931 events
in under nine seconds, and the receiving database confirmed what the design
promised: two hosts, no event missing its turn, and not one content field or
title in any shipped row.

The interesting part was the data. That machine had 2719 OpenCode sessions
since June, almost all one turn with two tool calls, arriving in pairs every
thirty minutes: a cron job, not a person. Useful to see, and it made the real
problem obvious. /api/sessions had no limit, so the dashboard fetched every
session every three seconds and rendered them all in one table: 1.3 MB and
1.35 s per poll at 3110 sessions, with the rollup's twelve correlated
subqueries running for every row before most were thrown away.

Paging and matching now happen in SQL. The table asks for 200 rows and grows
by 200; the search box and the stat pills are query parameters, with the pills
using EXISTS so the rollup never runs for a session that will not be shown.
The header stats moved to their own aggregate endpoint, since summing the page
would have reported the fleet wrong. Same data, 85 KB and 0.12 s per poll.

Also: shipped sessions have no title, so the title column showed a raw id and
read like a corrupted one. Ids now render as ids, with the full value on hover.

## 2026-09-06 - Three chores: a real Roo log, a workspace that is not recorded, and safe screenshots

Roo Code was the last adapter with real data available, so it got checked
against three actual tasks. It was written from the XML tool protocol described
in the public format notes; the real logs use the native one, where the
end-of-turn marker is a tool call named attempt_completion rather than an XML
element. Nothing closed a turn, so every Roo session sat running until the
30-minute sweep, and the workspace regex never matched, so they all grouped
under "roo-code" instead of a repo name. Both fixed: turns end at
attempt_completion whichever protocol carries it, and the workspace comes from
history_item.json, which simply has a field for it. Two smaller things fell out
of that. A task can complete more than once, so an assistant message with no
open turn opens one instead of being dropped, and a completed turn stays
addressable long enough for the tool result that acknowledges it to land. After
the fix every count matches the raw files exactly: 48 model messages, 52 tool
responses, 4437771 input tokens for the largest task, and re-polling changes
nothing.

Antigravity's workspace question closed as "cannot be done". On a machine with
three conversations only one had a row in conversation_summaries.db, and for the
other two the workspace appears nowhere on disk: the only paths in those blobs
are the CLI's own config directories. Documented instead of guessed.

The README screenshots were stale because a fresh capture would have shown real
repo names and prompts. Now `npm run demo` writes an invented fleet, and the
screenshots come from that: eight sessions across six sources, with a failed
turn, tool errors, subagents, a running turn and an approval gate. Making that
approval render properly was a small lesson in the UI's own rules, since the
trace resolves a tool name through the call that requested it and only shows
Allow/Deny for TrueForge sessions. Also, with a fleet of two machines the token
total read 10267.1M, so the formatter learned about billions.

## 2026-09-07 - Handing the charts to Grafana

Grafana shipped Agent Observability, with coding-agent plugins for Claude Code,
Cursor, OpenCode and Codex that default to metadata-only capture and even have
a local mode. That is this project's problem statement with a product team
behind it, so the interesting question stopped being "how do we compete" and
became "what do we do that they cannot". The answer I gave myself was
retroactive history, and it was wrong - see the correction below, added the same
day.

So: AgentLens collects, Grafana renders. `GET /metrics` exposes the fleet in
Prometheus format and `docs/grafana-dashboard.json` is an importable dashboard.
No charts were added to the AgentLens UI, deliberately.

The metrics are recomputed from SQLite per scrape rather than counted in
memory, which keeps the collector and the exporter from disagreeing and makes a
deleted database read as a counter reset. Grouped by source, agent and model
only; a session label would have made cardinality unbounded. 462 series and
44 KB at 3,110 sessions, 0.22 s per scrape, so the planned 15-second memo was
not needed. The tool-error and denial predicates are the same SQL the dashboard
uses, so a tool error means one thing in both places.

Two things worth writing down. Cost was already being captured by OpenCode and
Roo Code and had never been summed anywhere: the shared database turned out to
hold $1,391 of reported spend, which nobody had seen. And OpenCode reports cost
twice, per message and again on turn.done, so a naive sum double counts; a
session now takes its turn totals when it has them and its message costs
otherwise. Nothing is priced locally, because adapters fold cache reads into
input tokens and cache reads are most of the 10.3B tokens while costing a
fraction, so a price table would produce confident nonsense.

Verified with a throwaway Prometheus and Grafana in Docker scraping the demo
fleet under a synthetic load generator: every panel binds and draws, and
/metrics agrees with /api/stats on sessions, tool calls and tokens to the digit.
The screenshot in the README is that, not anyone's real fleet.

## 2026-09-07 - Correction: they do backfill history

The entry above claims Grafana's plugins only see sessions started after
installation, so reading existing logs was AgentLens's remaining edge. That is
false. `agento11y history import <claude-code|codex|cursor|opencode|pi>` exists,
with a session picker, `--since` defaulting to 90 days, `--all`, `--dry-run`, a
ledger so repeats do not double-export, and `--local`. A dry run on this machine
planned 140 sessions and about 11,946 turns.

I asserted the opposite repeatedly, in the README, in PR #47 and in a release
note, having read their plugin docs but never their CLI's help output. The docs
describe how capture works; the binary lists what it can do. Reading the second
would have taken one command.

What genuinely remains: harness coverage they do not have (dsh, Roo Code,
Antigravity CLI, TrueForge), the trace view and its approval gate, the
investigator agent, and being self-hostable and open end to end. That is a
narrower claim than the one this log made this morning, and the recommendation
for a team of four is now plainly their tool, not this one.

## 2026-09-07 - Cache tokens were being thrown away

Grafana's local viewer shows per-session cost for Claude Code and a 96% input
cache-hit rate. I had said the day before that a price table here would be
"confident nonsense" because adapters fold cache reads into input tokens - true
of the adapters, not of the logs. Claude Code reports `input_tokens`,
`cache_creation_input_tokens` and `cache_read_input_tokens` separately, and
`claude-code.ts` was adding all three into one number and discarding the split.
Five adapters did the same thing with their own field names.

Fixed with one helper, `usageOf` in emit.ts, so an event now carries
`inputTokens`, `outputTokens`, `cacheReadTokens` and `cacheWriteTokens`. Cache
reads cost a fraction of fresh input and cache writes cost more, so this is the
prerequisite for computing cost at all.

The rollups needed care to avoid a discontinuity: rows written before today fold
cache into `inputTokens`, so "tokens in" is now the sum of input, cache read and
cache write. Old rows and new ones therefore report the same total, which a test
pins. /metrics gained `kind="cache_read"` and `kind="cache_write"`.

On real logs the split is stark: 87 newly written events carried 244,047 fresh
input tokens against 1,054,044 cache reads, so 81% of that traffic was cache and
would have been priced as if it were full-rate input.

## 2026-09-07 - Ranking sessions by what looks wrong

The shared fleet is 3,153 sessions and most of them are a scheduled job that
runs twice an hour: one turn, two tool calls, nothing interesting. Sorted by
recency, which is all the table could do, the sessions worth looking at were
buried hundreds of rows down.

Sessions now carry a problem_score computed in SQL from four blunt signals: a
failed turn is worth 50, each tool failure 5 up to 20 of them, one point per
minute of the longest stall inside the session up to 30, and tool calls per turn
above ten up to 30. Every term is capped so one signal cannot swamp the others,
and the tool-failure term reuses the predicate the UI already uses, so a tool
the user declined still does not count as a fault.

`list_problem_sessions` in the MCP server claimed "worst first" and never
sorted - it filtered on hardcoded thresholds and inherited ORDER BY updated_at.
It now actually ranks, and drops anything scoring zero.

Ordering 3,153 sessions by score costs 308 ms against 214 ms for recency, so no
two-step query was needed. On the real fleet the top of the list is a session
with 7 failed turns and 18 tool failures, then one with 6 failed turns, then
764 tool calls across 69 turns with 42 failures - none of which was visible
before without scrolling.

The plan said no new UI chrome. One toggle in the table header was needed
anyway, because a ranking nobody can reach is not a feature.

## 2026-09-07 - Pricing the sessions the harness never priced

Cost only ever covered OpenCode and Roo Code, the two harnesses that report it
themselves. Claude Code, the biggest spender here, showed nothing. Grafana's
viewer prices it per session, so there was no excuse.

The awkward part was where to get prices. Inventing them was the thing I had
already refused to do once. models.dev is the database OpenCode itself prices
from, it has every model in this fleet but two, and it is served as one JSON
document. Its repository states no licence for the data, though, so shipping a
copy inside the package was out. Prices are fetched once a week instead and
cached under ~/.cache/agentlens. That is the only outbound request this tool
makes; it sends nothing, `AGENTLENS_PRICES=off` stops it, and pointing the same
variable at a file uses your own table. With no prices and no network, reported
cost still works.

Three details worth keeping. Harnesses name the same model differently -
`anthropic/claude-opus-5`, `~moonshotai/kimi-latest`,
`claude-sonnet-4-5-20250929` - so matching takes the part after the last slash
and then drops trailing segments until something hits, which lets a dated build
fall back to its base model. A session that reports its own cost is never
second-guessed. And an event without a cache-token split cannot be priced at
all: before v0.8.1 cache reads were folded into input, and charging those at the
input rate overstates a bill by roughly ten times, so those rows stay unpriced
rather than wrong.

`agentlens_cost_usd_total` now carries basis="reported" or basis="estimated",
because presenting a computed number as a charge would be exactly the sort of
confident nonsense this was meant to avoid. On the local fleet, 16 of 18 models
priced; the two misses are Claude Code's `<synthetic>` placeholder, which is not
a model, and a free DeepSeek preview.

## 2026-09-07 - A cost column

Cost existed in the API and in /metrics but never in the table anyone actually
looks at. It sits between Tokens and Duration now: what the harness charged, or
what the tokens are worth at published prices, never both. An estimate is dimmed
and says so on hover, so a computed number is never mistaken for a charge.

Two deliberate blanks. Under a cent shows nothing, because $0.00 reads like a
measurement and a blank reads like "not priced", which is the truth. And
sessions from before the cache split stay empty rather than wrong.

On the real fleet that is 27 of 194 rows priced today, one of them an estimate.
The rest fill in as collectors write split-aware events.

## 2026-09-07 - Masking secrets before they reach the disk

A session records whatever crossed it. A key pasted into a prompt, a
`printenv`, a `.env` read back by a tool: all of it landed in `agentlens.db` in
clear text, a file with no authentication in front of it. A token in a
transcript is a token at rest.

The pattern table is the tier-1 set from Grafana's agento11y, Apache-2.0, whose
patterns are hand-curated from Gitleaks. Twenty-two high-confidence formats:
cloud and provider API keys, GitHub and Slack tokens, private-key blocks,
connection strings carrying credentials, bearer tokens. Their mask format is
kept verbatim so their own fixtures serve as the tests here, and all 28
light-mode cases pass unchanged, which is the only real proof a transcribed
regex is faithful.

Their tier 2 is deliberately left out. It guesses at key=value shapes, which is
right for a product that must not leak and wrong here, because
`DB_PASSWORD=hunter2` in a transcript is often the thing you opened the
transcript to find.

Masking happens in the two prepared statements every adapter writes through,
not per field and not per adapter, so prompts, model output, tool arguments and
tool results are covered in one pass. The event is already serialized JSON at
that point and every mask is plain ASCII, so masking the serialized form cannot
break it. Cost is 2 microseconds for text with no secret in it and 4 with one.

Scanning the existing 44,934 events, 12 across 8 sessions contain something the
masker would now remove. Some of those are certainly the example tokens from
today's own work on this feature, and I did not look to find out which. Old rows
are not rewritten; `AGENTLENS_REDACT=0` turns the whole thing off.

A pleasing detail: the first push was rejected by GitHub's own secret scanning,
because the borrowed fixtures carry realistic example keys. That is exactly the
right behaviour from it, so the corpus is stored base64 and decoded by the test
rather than allowlisted.

## 2026-09-07 - Which branch was the agent on

Sessions now record a branch, read from `.git/HEAD` in the working directory the
harness already reports. A file read, not a `git` subprocess, so there is no
process per session and it still works where git is not installed. The walk goes
up from the working directory, because an agent is usually started somewhere
below the repository root, and a `.git` that turns out to be a file is followed
to the real gitdir, which is how worktrees and submodules look.

Recorded once, when the session row is created, and never overwritten. A session
that outlives a checkout keeps the branch it began on; the logs do not say when
a checkout happened, so anything else would be invention. On a fresh ingest of
the local logs, 146 of 196 sessions got one - the rest are TrueForge, which has
no working directory, and directories that are no longer repositories.

Deliberately not a Prometheus label, against the plan. Branch is the classic
unbounded dimension: this fleet has four today, but a team on ticket branches
would produce hundreds over a year, multiplied by every agent. It lives in the
table and the filter instead, which is where "what ran on release/2.4" is
actually asked.

## 2026-09-07 - Branch names travel now

The shipper's rule was "nothing that describes the work", which kept branch
local along with titles. Seeing the shared fleet without it made the tradeoff
concrete: a branch name is a great deal less than a prompt and answers a
question the fleet view could not, namely what ran on `release/2.4`. So it
ships, with `AGENTLENS_SHIP_BRANCH=0` for anyone whose branch names say more
than they would like.

The receiving side needed an explicit branch on `upsertSession`, since the
branch normally comes from reading `.git/HEAD` and there is no working
directory to read on the shared server. Ingest bounds it at 200 characters and
ignores anything that is not a string, on the principle that everything
crossing that endpoint is untrusted.

## 2026-09-07 - The branch that would not travel

Shipping the branch appeared to work and did nothing. A full resend of 2,973
sessions moved 91,552 events to the shared server and left every branch null.

`ensureSession` returns early when a session already exists, which is the right
shape for the common case and meant a shipped branch could only ever land on a
session the receiver had never seen. Every session had been seen. The fix is
the same one already used for titles: fill the gap when the field is empty.

Only an explicit branch from a shipper backfills. A branch derived from a local
working directory still lands once, when the session is first seen, because
filling it in later would stamp today's checkout onto work done on another
branch. That distinction is now a comment next to the code that makes it.

## 2026-09-07 - The branch arrived and did not fit

Branches reached the shared server and rendered as "deve…". The agent cell was
capped at 170px from when it held only a repository name, and the branch
appended to it had nowhere to go.

The cell is now a flex row of two spans with a 300px cap, so the repository
keeps its width and the branch gives way first if anything has to. Checked
against the real shared fleet at the browser's own width: nothing clipped, and
the table still fits with no horizontal scroll, which was the constraint that
made this column narrow in the first place.

## 2026-09-07 - Worst-first pushed the table off its own edge

Sorting by problem score put the heaviest sessions on screen at once, and the
Updated column went off the right edge of the card. The widths had only ever
been checked against the recency view, where every row is a one-turn cron job.

Two fixes, both of which the fleet needed anyway. Durations over an hour now
read `66h 26m` rather than `3985m 54s`, which is narrower and, more to the
point, legible - nobody can read 3985 minutes. And the title column, sized at
240px back when titles were prompt text, is 170px now that a shared fleet's
titles are session ids of about eighteen monospace characters.

Measured on the real shared fleet in worst-first: the table is 1042px in a
1042px card, Updated fully visible, and two titles out of two hundred clip -
both local sessions with real prose, which keep their tooltip.

## 2026-09-07 - An outside review, and where it was right

An external review of the tree. Its headline finding was correct and is the
kind of gap worth having someone else find: masking covered `events.raw` and
nothing else. A session title is the first eighty characters of the first
prompt, and a turn error is model or tool text, and both were written to their
own columns in clear. The sharpest illustration was OpenCode, where the same
error string went through `putEvent` masked and into `turns.error` in the
clear, in the same function.

Masking now covers both columns, through `maskText` at every writer: session
titles from six adapters, turn errors from `closeTurn`, `failTurn` and
OpenCode's own state update. `agent_name` is left alone deliberately - it is a
directory basename, and masking it would only mangle repository names.

Also fixed from the same review: the problem score divided two integers, so
fourteen tool calls over three turns scored as four rather than 4.67; the fleet
table's "show more" kept offering more past the server's 2000-row cap, which
3,179 sessions on the shared server made reachable; a port already in use
crashed with a stack trace instead of naming the port; and the README still
claimed the shared server was "not built yet" several sections after describing
how to run one.

Two findings did not survive checking. The claim that the `seq` backfill scans
the whole table on startup is wrong - `EXPLAIN QUERY PLAN` shows
`SEARCH events USING INDEX idx_events_seq`, because the index is created before
the backfill runs. And the uncommitted layout change it flagged was committed
before the review was read.

## 2026-09-07 - The writer that escaped the net

The reviewer came back and found one: dsh writes a session title through its own
inline `UPDATE`, which the sweep for call sites missed because it was not a
named prepared statement. Inert on the append path, where the title lands before
the session row exists, but the truncation reset in `poll()` re-reads a whole
file against an existing session and would put the raw title back over the
masked one.

Fixing that one line would have left the same trap for the next adapter, so
titles now have a single named writer, `renameSession` in emit.ts, which masks.
Claude Code's own overwrite moved onto it too. Grepping `UPDATE sessions SET
title` across the sources returns emit.ts and nothing else, which is the
property worth having: an adapter cannot reach that column directly.

## 2026-09-07 - Masking the history that predates masking

Masking guards writes, which leaves everything written before it in the clear:
event bodies from before v0.10.0, titles and turn errors from before v0.12.4.
`agentlens redact-history` walks the store and masks what is left, dry by
default, copying the database before it writes.

It can run over every row without knowing which are old, because masking is
idempotent, and that is worth stating precisely rather than assuming: a mask
literal contains no pattern, so re-masking returns the text byte for byte. The
one case that looks like it should bite does not - `[REDACTED:bearer-token]`
contains "earer" and so trips the cheap hint gate, but the bearer pattern needs
whitespace after it and finds a hyphen. Verified for all twenty-two.

`seq` is deliberately left alone. A shipper has already sent these events with
their content stripped, so there is nothing for a shared server to catch up on,
and bumping it would resend tens of thousands of rows to no purpose.

On the local store: 17 events, no titles, no errors. Integrity check clean, row
counts identical, second pass finds nothing.

And a thing worth remembering rather than the code change: the local dev server
had been running since the previous morning, holding a checkout from before any
of this existed, quietly writing unmasked rows the whole time. A backfill is
worth nothing until the process that made the mess is restarted.

## 2026-09-07 - Taking the content off the shared host

v0.13.0 went out to both machines, which is what `redact-history` was published
for: the shared server had nothing to mask, and proton, which had been shipping
since before any of this existed, had thirty events. Masked, rescanned clean,
backup left beside the store. Its shipper picked up where it left off - one
session on the next tick, no resend - because the backfill leaves `seq` alone.

The shared server still held three `claude-code` sessions from early July, from
before `AGENTLENS_SOURCES=none` was pinned into the unit: 74 turns, 540 events,
416KB of real transcript. Nothing the masker objects to, and still the wrong
thing to have on a machine other people can reach, so they are gone, along with
three stale upgrade backups holding the same text. The DELETE is only half of
it - VACUUM is what returns the pages, otherwise the transcripts sit in free
space inside the file. 3,183 sessions became 3,180, all of them shipped
metadata.

Two things learned the hard way. Deleting rows on a remote host got refused
twice by the permission classifier, correctly, so the command went to the user
instead - and then both of us ran it. The second run found no matching rows,
built `IN ()`, threw, and the `&&` chain skipped the restart it was supposed to
end with. A cleanup command that stops a service should not leave the restart
behind a conjunction that an empty result set can break.

## 2026-10-19 - Failure codes on the investigator's verdict

Incident reports were free text, so two investigations of the same kind of
failure could not be counted together. `publish_incident_report` now takes a
list of `{session_id, code}` pairs from a fixed vocabulary: tool-error, loop,
stall, wrong-premise, approval-wait, model-error, other. The first cut put one
list of codes on the whole report, which reads fine on the dashboard but loses
which session (and so which agent) a code belongs to, and a report can cover
three sessions from three agents. Per-session rows in `report_codes` keep the
per-agent failure mix one join away. Session ids the model names are checked
against the store before anything is written, since an invented id would
quietly skew those counts.

## 2026-11-01 - Retried tool calls

Agents rarely report a broken tool; they call it again. A talk at MCPCon 2026
put it as "agents don't file bugs, they retry", so AgentLens now looks for
that. A failed call to tool T is retried by the first call to T among the next
three calls in the same thread that were issued after the failure came back.
Calls made before that, in the same message or in parallel, could not have been
reacting to it, and a subagent's thread is its own, so neither counts. Failure means what the rest of
the dashboard means by it: the same `TOOL_ERROR` SQL, which already leaves out
calls the user declined. The trace marks each failed call as retried with the
same or changed args, and whether the retry worked, failed again or is still
pending. A fleet table, `GET /api/retries` and an MCP tool for the investigator
roll it up per tool and per MCP server (`mcp__<server>__<tool>`).

Against a copy of the local database (429 sessions, Aug 12 to Oct 20) the
rollup takes 66 ms for its last week of activity and 376 ms for all of it, so
it is computed on request with no cache. The surprise was Bash: 712 failures, 694 "retried", 1
with identical arguments and 3 with the same command. Reading samples by eye,
the call after a failed `ls` or `git fetch` is usually the agent moving on to a
different command, not retrying. For a focused tool like an MCP `get_issue`,
"called it again" means a retry; for a shell it means very little. Same args is
the column to read for blind retries, so the table and the API rank by it
first, and the Retried column explains itself on hover. Shrinking the window to one call barely helps (Bash 646 instead of
694), because the very next shell command is still a shell command.

The first cut said "not in the same message" and a review caught that it was
not enough. The Claude Code adapter writes one record per `tool_use`, so two
parallel Bash calls arrive as two model messages, and 39 "retries" in the real
data were issued before the failure they supposedly retried had come back. The
rule is now positional: a retry has to come after the failed call's response.

The copy needed the WAL too: the database had 68 MB of uncheckpointed pages,
and copying only `agentlens.db` would have dropped them.

Two follow-ups from the review. A retry the user declined used to show as
"worked", because a decline is not a failure; it now reads "declined" and does
not count as recovered (10 retries in the local data). And the decline filter
matched any "rejected", which also hid real failures: git's `! [rejected]`, a
GitHub push-rule rejection, ripgrep rejecting a pattern. The real declines all
say "the user rejected" (OpenCode, dsh), so that is what it matches now, and 8
hidden tool errors in 8 sessions show up again.

## 2026-11-04 - Coding state and read-only MR watches

The highest-frequency personal toil was not failed agents; it was asking agents
whether they were done and manually polling MRs. AgentLens now derives current
coding state from the newest turn, current approvals, and recent activity rather
than marking a session failed forever because an old turn failed. A second state
tracks an explicitly registered GitLab MR: ready means current-head CI is green,
done means merged, and a stale pipeline can never satisfy a new head.

The watcher uses the existing `glab` authentication with no new dependency. It
deduplicates by project, MR IID, and head SHA, polls every 20 seconds, and stops
on a terminal state, two consecutive read failures, a head change, or 30
minutes. Registration derives the head from GitLab instead of trusting the
session's original branch. GitLab remains read-only; watch state is local
SQLite, and nothing is shipped to another AgentLens host.

Verification: 137 server tests and the full production build pass. A live local
collector ingested the real session stores into an isolated database, and a
read-only watch of metarepo MR !1944 accepted its current-head green pipeline as
ready. Duplicate registration left one row. That live check caught an internal
SQLite row-number field leaking into the JSON, which is now covered by a test.
Follow-up review also covered persisted deadlines, one-failure recovery,
ownership conflicts, and natural or forced termination racing an explicit
re-check. Every registration now supersedes the prior watch generation, so an
older loop cannot overwrite a newer result or disappear without starting its
waiting replacement.

## 2026-11-05 - Repeatable investigations

Investigation clicks used to create a fresh TrueForge session every time, while
trace tools read whatever the live database contained when the model called
them. That made retries expensive and let an in-place event update change the
evidence halfway through an investigation. Launches are now keyed by session or
fleet event revision and persist their TrueForge session and turn ids. Repeated
clicks reuse that launch; a new revision starts a new one. Each suspect trace is
stored as a secret-masked snapshot, and trace/export tools accept its snapshot
id, so parallel subagents all read the same evidence. Publication accepts the
investigation id and returns the existing report on retry; legacy calls without
one deduplicate identical content.

The surprising part was that `MAX(events.seq)` alone was not enough. OpenCode
updates event rows in place and bumps their sequence, so filtering a live trace
by the old sequence drops the updated row instead of recovering its old text.
Persisting the projection is what makes the snapshot real. Verification covers
that mutation, concurrent launch deduplication, fleet revision advancement,
turn-failure recovery on the same root session, snapshot-aware MCP reads, and
idempotent publication, alongside the existing server suite and production
build.

## 2026-11-06 - Fleet identity must name the suspects

The first live fleet investigation immediately invalidated itself: the global
`MAX(events.seq)` advanced as the investigator wrote its own session, and other
active but clean sessions moved it too. Re-clicking therefore created another
investigation instead of reusing the running one. Fleet launches now derive
their identity from the sorted snapshot ids of the suspect sessions shown by
`list_problem_sessions`, with the investigator excluded. The MCP tool and launch
preparation share that same list. Clean or investigator activity does not move
the identity; a changed suspect snapshot starts a new investigation. Existing
launches created with the global revision get one new launch after this change,
then repeated clicks deduplicate as intended.

Live verification also caught `SQLITE_BUSY_SNAPSHOT`: a deferred snapshot read
transaction can fail when it upgrades to a write while the collector is active.
Snapshot creation and launch preparation now use immediate transactions. A
second-process test held a write lock for 500 ms while preparation started; it
waited and completed instead of failing.

## 2026-11-18 - Read-only hints and an unverified-claim code

The five read tools on the MCP server now declare `readOnlyHint: true`; only
`publish_incident_report` said anything about side effects before, so a client
that auto-approves read-only tools had nothing to go on. A test lists the tools
and fails if a new one arrives without an explicit hint.

The failure vocabulary gains `unverified-claim`: the agent said it was done or
passing without running a check that was available. A talk at MCPCon 2026 on
failure modes from 6,000 agent traces listed it among the process and
self-assessment failures, and none of the existing codes fit; `wrong-premise` is a false belief
about the environment, not a skipped check. Earlier reports keep their codes.

## 2026-11-21 - Five review findings at the collector boundaries

Explicit zero cache reads now survive `usageOf`, so uncached calls are priced while
pre-split history stays unpriced. Ingest enforces source and id ownership without
breaking same-source corrections, refuses orphan writes, caps names and bodies,
and returns conflicts atomically. Shipper requests are byte-batched in dependency
order; a single oversized row fails without moving the cursor. The stale-turn
sweep touches its sessions so shippers see turn-only closes. Non-loopback API
startup now requires a bearer token, Host headers are
checked, approval is TrueForge-only, and MCP and ingest bodies have hard limits.
Hono, its Node server, Zod, and the MCP SDK moved to patched releases; TrueForge
stays pinned to the tested 0.1.3 client rather than floating to a new API.

The compatibility surprise is the shared dashboard: its ordinary fetches and
native `EventSource` cannot supply the new bearer themselves. The README therefore
requires an authenticating reverse proxy for that mode instead of putting tokens
in URLs or browser storage. Verification: 161 server tests, server typecheck,
both production builds, real default and bearer-protected API/metrics/dashboard
smokes, and an authenticated end-to-end HTTP ship pass.
The runtime audit retains five transitive advisories, including the Express
`proxy-addr` path that this Hono/node:http listener does not use.

## 2026-11-21 - Sampled P2 follow-ups

Branch reads no longer freeze a cwd's first HEAD, relative gitdirs resolve from
the `.git` file, and OpenCode completion costs can be corrected in place. Private
key masks stay inside their serialized JSON string, and incident report text is
masked before hashing and storage. Session links are encoded and MR badges accept
only HTTPS. GitHub Actions and the token-receiving OCR reusable workflow are
pinned to reviewed commit SHAs; a separate production audit is advisory while
known transitive findings remain.

The fleet's recency index is joined by page-local turn and event rollups, with
scores still computed before page selection. Traces mount the newest 200 events
and prepend older slices on request, preserving scroll position and searching
the full event set. Six web tests now run beside the server suite with no new
test framework. Reported and estimated cost are now separate gauges,
`agentlens_reported_cost_usd` and `agentlens_estimated_cost_usd`: review caught
that a valid downward OpenCode correction is not a counter reset, so Grafana no
longer applies `rate()` to either valuation.

Verification: 170 server tests and 6 web tests, server typecheck, both production
builds, workflow YAML parsing, and `git diff --check` pass. The recency query plan
uses `idx_sessions_updated`. Both changed PromQL panels
also execute against a Prometheus-compatible datasource; the combined-cost stat
returned zero with both families absent, proving its fallback. External users of
`agentlens_cost_usd_total` must migrate to the appropriate new gauge.

## 2026-11-21 - Prepare 0.14.0

The package version moves to 0.14.0 because two public contracts changed:
non-loopback serving now requires a bearer-aware client or proxy, and the old
combined cost metric is replaced by reported and estimated gauges. The published
manifest now declares the existing Node 22+ requirement, and the harness map names
the six MCP tools that actually exist rather than the earlier get_trace/get_metrics
placeholders. The generated package README is refreshed by the normal build.

Verification: 170 server tests and 6 web tests, server typecheck, the complete
production build, and `npm pack --dry-run` pass. The dry run contains 35 files,
including `dist/index.js` and the updated README, at 437,217 unpacked bytes. No
publish or tag has been created.

## 2026-11-25 - Verify incident report evidence

`publish_incident_report` now requires an `evidence` list: at least one quote per
tagged session, 8 to 240 characters, optionally with the `snapshot_id` it was read
from. Each quote is masked like the body, then must occur in that session's stored
events, or in the pinned snapshot when one is cited, or the report is rejected with
the failing items named. Verified quotes are appended to the report body. The idea
comes from LiteLLM Lens, which drops a finding unless its quotes are literal
substrings of the cited trace.

Surprise: matching against string values alone refused 107 of 158 genuine
tool-argument quotes cut from real Claude Code traces. The trace tools show
arguments as JSON, so natural quotes include keys and the quote that wraps a
stringified value. Matching each event's JSON text, modulo escapes and whitespace,
accepts all 288 genuine quotes from 20 real suspect sessions, while 170 of 180
quotes cited to the wrong session are refused; the other 10 really occur in both.

Verification: 175 server tests and 6 web tests, server typecheck, and the complete
production build pass. The end-to-end runs used a scratch database ingested from
local transcripts and an MCP HTTP client; the investigator agent in TrueForge was
not re-seeded or run.

## 2026-12-06 - Synthetic investigator trace ablations

Added a frozen eight-scenario synthetic corpus with generator-known root causes,
existing failure codes, discovery/confirmation splits, and canonical content hashes
for full, tool-output-redacted, timing-redacted and decisive-evidence-redacted
traces. Pure mutation and scoring code separates exact correctness from quote
provenance, unsupported/contradictory labels, unsafe confidence, and coverage.
The live runner reuses pinned MCP snapshots and the investigator's approval gate,
capturing report arguments without approving publication; it uses a separate
synthetic database and requires explicit live/cost approval.

Surprise: redacting repeated call arguments is insufficient while derived retry
metadata still says `sameArgs: true`; the decisive loop ablation now nulls that
field too. Review also caught diagnosis-bearing session titles and fleet/full-trace
side channels. Model-visible IDs are now opaque, titles neutral, only the selected
split is materialized, fleet tools are disabled, and a successful pinned trace
read plus a real approval action are required. PR review then added JSON-only and
expected-content guards for decisive targets, existing-database identity checks,
and a token-priced approved cost ceiling that includes resumed runs. A second
round made report-only a server-side write prohibition, retry targets specific,
unscoreable pairs explicit, and budget accounting eager and usage-complete. The healthy
control uses `other` plus `no-failure` because the existing report vocabulary has
no `none`. Live model results remain pending plan and cost approval; no model
result is inferred from deterministic tests.

Verification: 208 server tests and 6 web tests, server typecheck, web production
build, frozen-corpus regeneration, the 40-run dry plan, and an offline scoring CLI
check pass. The CLI check used one labeled test prediction under `/tmp/opencode`;
it is not saved or reported as a model result.

## 2026-12-07 - Support paused live investigator streams

Current TrueForge reports usage on `model.message.delta`, can pause at
`turn.update`, and the pinned SDK may reject that update before yielding it. The
runner now keeps one usage record per message id, accepts camelCase and
snake_case turn metrics, and recovers complete persisted events through the raw
read API. Report inspection no longer depends on empty delta argument fragments.
Both older `turn.done` and current paused-update approval shapes remain covered.

Verification: 209 server tests and 6 web tests, server typecheck, both builds,
and diff checks pass. A 20-run discovery split completed with complete usage and
no incident publication. Earlier failed attempts remain preserved as execution
failures and are not treated as model correctness results.

## 2026-12-07 - Prepare 0.15.0

This release adds the frozen synthetic investigator evaluation harness and the
live stream compatibility needed to run it against current TrueForge. It keeps
incident investigation report-only and records sanitized predictions, paired
scores, limitations, and token-derived cost separately from model correctness.

Verification: 209 server tests and 6 web tests, server typecheck, both production
builds, frozen corpus regeneration, and `npm pack --dry-run` pass. Npm
authentication is not currently available (`npm whoami` returns 401), so package
publication remains blocked until credentials are restored.

## 2026-12-24 - Prepare 0.15.1

Security and correctness fixes since 0.15.0. The MCP port now refuses requests
from web pages: in 0.15.0 a site whose name resolved to 127.0.0.1 could read
traces through it. Masked rows stay valid JSON, and copies of a secret that
masking missed (titles, errors, reading cursors, `redact-history` backups) are
now covered. dsh sessions count cache reads, so their tokens and cost are no
longer too low.

Verification: 228 server tests and 6 web tests, server typecheck and both
production builds pass. The packed package was installed next to the published
0.15.0: a request to the MCP port with a foreign Host header gets 200 from
0.15.0 and 403 from 0.15.1.
