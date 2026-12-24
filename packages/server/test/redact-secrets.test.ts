import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { db, insertEvent, seedSession, sessionTrace, upsertEvent } from "./fixtures.ts";

const { redactSecrets, maskAndCut, maskText } = await import("../src/redact-secrets.ts");
const { upsertSession, upsertTurn } = await import("../src/db.ts");
const { renameSession } = await import("../src/sources/emit.ts");

// Fake credentials are assembled at runtime rather than written out. They are
// invented, but they match real formats by design, and a literal in the source
// trips GitHub's secret scanning - which is the scanner doing its job, so the
// answer is to not write them down rather than to dismiss the alert.
const fake = {
  openaiProject: "sk-" + "proj-" + "abcdefghijklmnopqrstuvwxyz0123456789ABCD",
  githubPat: "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij",
  awsKey: "AKIA" + "IOSFODNN7EXAMPLE",
};
const privateKey = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\nabcd\n-----END RSA PRIVATE KEY-----";

// Their own corpus, taken verbatim from grafana/agento11y
// redaction/fixtures/strings.json (Apache-2.0), light mode with emails off,
// which is the tier-1 set this port implements. If a pattern is transcribed
// wrong, one of these fails.
//
// Stored base64: the inputs are deliberately realistic example keys, and
// GitHub's secret scanning blocks a push that carries them in the clear -
// which is a fair thing for it to do, and not worth an allowlist entry.
const corpus = readFileSync(new URL("./fixtures/agento11y-light.json.b64", import.meta.url), "utf8")
  .split("\n")
  .filter((l) => l && !l.startsWith("#"))
  .join("");
const cases: { id: string; input: string; expected: string }[] = JSON.parse(
  Buffer.from(corpus, "base64").toString("utf8"),
);

test("every agento11y light-mode fixture masks exactly as theirs does", () => {
  assert.ok(cases.length >= 28, "corpus should not shrink silently");
  for (const c of cases) {
    assert.equal(redactSecrets(c.input), c.expected, c.id);
  }
});

test("tier-2 shapes are deliberately left alone", () => {
  // `DB_PASSWORD=hunter2` in a transcript is often the thing you are reading
  // the transcript to find, so key=value guessing stays out.
  assert.equal(redactSecrets("DB_PASSWORD=hunter2secretvalue"), "DB_PASSWORD=hunter2secretvalue");
  assert.equal(redactSecrets('{"api_key": "s3cret"}'), '{"api_key": "s3cret"}');
});

test("ordinary transcript text is untouched", () => {
  const text = "Run `npm test -- retry`, then check src/webhooks/retry.ts:41 and the ETIMEDOUT at 10.4.2.19:5432.";
  assert.equal(redactSecrets(text), text);
  assert.equal(redactSecrets(""), "");
});

test("a secret in a tool result never reaches SQLite", () => {
  seedSession("r-tool", { turns: [{ id: "rt1" }] });
  insertEvent.run({
    id: "r-e1",
    session_id: "r-tool",
    turn_id: "rt1",
    thread_id: null,
    type: "tool.response",
    created_at: "2026-09-01T00:00:00Z",
    // What `printenv` or a .env read looks like coming back from a tool.
    raw: JSON.stringify({ content: `GITHUB_TOKEN=${fake.githubPat}\nAWS_ACCESS_KEY_ID=${fake.awsKey}` }),
  });

  const stored = db.prepare(`SELECT raw FROM events WHERE id = ?`).get("r-e1") as { raw: string };
  assert.ok(!stored.raw.includes(fake.githubPat), "the GitHub token is gone");
  assert.ok(!stored.raw.includes(fake.awsKey), "the AWS key is gone");
  assert.ok(stored.raw.includes("[REDACTED:github-pat]"));
  assert.ok(stored.raw.includes("[REDACTED:aws-access-token]"));
  // Still valid JSON, and the surrounding text survives.
  const trace = sessionTrace("r-tool");
  assert.ok(trace.events[0].raw.content.includes("GITHUB_TOKEN="));
});

test("a secret in a prompt is masked too, and mutated rows stay masked", () => {
  seedSession("r-prompt", { turns: [{ id: "rp1" }] });
  const row = {
    id: "r-e2",
    session_id: "r-prompt",
    turn_id: "rp1",
    thread_id: null,
    type: "turn.created",
    created_at: "2026-09-01T00:00:00Z",
    raw: JSON.stringify({ input: [{ type: "user.message", content: `use ${fake.openaiProject} for this` }] }),
  };
  insertEvent.run(row);
  // OpenCode rewrites a row in place; the rewrite goes through the same gate.
  upsertEvent.run({ ...row, raw: JSON.stringify({ input: [{ type: "user.message", content: `retry with ${fake.openaiProject}` }] }) });

  const stored = db.prepare(`SELECT raw FROM events WHERE id = ?`).get("r-e2") as { raw: string };
  assert.ok(!stored.raw.includes(fake.openaiProject));
  assert.ok(stored.raw.includes("[REDACTED:openai-project-key]"));
  assert.ok(stored.raw.includes("retry with"), "the rewrite landed, masked");
});

test("a private key block is masked whole", () => {
  const out = redactSecrets(`here it is:\n${privateKey}\nthat was it`);
  assert.equal(out, "here it is:\n[REDACTED:private-key]\nthat was it");
});

test("a private key in one serialized JSON string is masked without breaking JSON", () => {
  const raw = JSON.stringify({ content: privateKey, sibling: "unchanged" });
  assert.deepEqual(JSON.parse(redactSecrets(raw)), {
    content: "[REDACTED:private-key]",
    sibling: "unchanged",
  });
});

test("private-key markers in separate JSON strings do not consume sibling fields", () => {
  const value = {
    begin: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234",
    sibling: "keep this field",
    end: "abcd\n-----END RSA PRIVATE KEY-----",
    after: "keep this too",
  };
  const raw = JSON.stringify(value);
  assert.equal(redactSecrets(raw), raw);
  assert.deepEqual(JSON.parse(redactSecrets(raw)), value);
});

test("a secret in a session title is masked", () => {
  // A first prompt that opens with a key becomes the session title.
  upsertSession.run({
    id: "r-title2",
    agent_name: "repo",
    title: `use ${fake.githubPat} to fetch it`,
    created_at: "2026-09-01T00:00:00Z",
    updated_at: "2026-09-01T00:00:00Z",
    created_by: "test",
    source: "claude-code",
  });
  const t = db.prepare(`SELECT title FROM sessions WHERE id = ?`).get("r-title2") as { title: string };
  assert.ok(!t.title.includes(fake.githubPat), "the token is not stored in the title");
  assert.ok(t.title.includes("[REDACTED:github-pat]") && t.title.includes("to fetch it"));
});

test("a turn error carrying a key is masked", () => {
  seedSession("r-err");
  upsertTurn.run({
    id: "r-err-t1",
    session_id: "r-err",
    created_at: "2026-09-01T00:00:00Z",
    completed_at: "2026-09-01T00:01:00Z",
    status: "error",
    error: `auth failed for ${fake.openaiProject}`,
    ingested: 1,
    pending_actions: 0,
  });
  const row = db.prepare(`SELECT error FROM turns WHERE id = ?`).get("r-err-t1") as { error: string };
  assert.ok(!row.error.includes(fake.openaiProject));
  assert.ok(row.error.includes("[REDACTED:openai-project-key]"));
  assert.ok(row.error.startsWith("auth failed for"), "the rest of the message survives");
});

test("a harness that renames a session cannot smuggle a secret past the mask", () => {
  // dsh names a session after it starts, overwriting the title. That write goes
  // through renameSession now rather than an adapter's own UPDATE.
  seedSession("r-rename", { source: "dsh" });
  renameSession("r-rename", `debug ${fake.awsKey} in staging`);
  const row = db.prepare(`SELECT title FROM sessions WHERE id = ?`).get("r-rename") as { title: string };
  assert.ok(!row.title.includes(fake.awsKey));
  assert.ok(row.title.includes("[REDACTED:aws-access-token]") && row.title.includes("in staging"));
});

// One example per pattern, with the character that ends it up to the caller.
const samples: Record<string, string> = {
  "github-pat": fake.githubPat,
  "aws-access-token": fake.awsKey,
  "openai-project-key": fake.openaiProject,
  "twilio-api-key": "SK" + "0123456789abcdef".repeat(2),
  "slack-token": "xoxb-" + "1234567890-abcdef",
  "npm-token": "npm_" + "a1B2".repeat(9),
  "bearer-token": "Bearer " + "abcdefghijklmnopqrstuvwxyz",
  "connection-string": "postgres://user:" + "pw@db/app",
};

test("masking never breaks the JSON around a secret, however deeply it is quoted", () => {
  for (const [id, secret] of Object.entries(samples)) {
    for (const text of [`X="${secret}" npm test`, `X='${secret}'`, `a\n${secret}\nb`, `C:\\${secret}\\`, secret]) {
      // Tool arguments are JSON inside JSON, and a quoted transcript goes deeper.
      let raw = JSON.stringify({ content: text, sibling: "kept" });
      for (let depth = 1; depth <= 3; depth++) {
        const out = redactSecrets(raw);
        let value: unknown = out;
        for (let i = 0; i < depth; i++) value = i === 0 ? JSON.parse(value as string) : JSON.parse((value as { args: string }).args);
        assert.equal((value as { sibling: string }).sibling, "kept", `${id} at depth ${depth}`);
        assert.ok(!out.includes(secret), `${id} at depth ${depth} in ${JSON.stringify(text)}`);
        raw = JSON.stringify({ args: raw });
      }
    }
  }
});

test("a token is masked right after an escape, a colour code or a percent-escape", () => {
  for (const [id, secret] of Object.entries(samples)) {
    for (const before of ["\n", "\t", "\r\n", "\u001b[32m", "\u001b[1;31m", "token%3D"]) {
      const raw = JSON.stringify({ content: before + secret });
      assert.ok(redactSecrets(raw).includes(`[REDACTED:${id}]`), `${id} after ${JSON.stringify(before)}`);
    }
  }
});

test("connection strings are masked for every scheme and with an escaped password", () => {
  for (const scheme of ["postgres", "postgresql", "mysql", "mongodb", "mongodb+srv", "redis", "rediss", "amqp", "amqps"]) {
    assert.equal(redactSecrets(`${scheme}://u:` + "pw@h/db"), "[REDACTED:connection-string]", scheme);
  }
  const raw = JSON.stringify({ content: "postgres://u:" + "p\\w@h/db end" });
  assert.equal(JSON.parse(redactSecrets(raw)).content, "[REDACTED:connection-string] end");
});

test("a secret cut short by a length limit is still masked", () => {
  const key = "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij";
  assert.equal(maskAndCut("x".repeat(60) + " " + key, 80), "x".repeat(60) + " [REDACTED:github-pa");
  assert.equal(maskAndCut("short", 80), "short");
});

test("text that repeats the start of a secret does not stall ingestion", () => {
  for (const start of ["postgres://", "postgres://a:", "-----BEGIN PRIVATE KEY-----", "Bearer "]) {
    const started = performance.now();
    maskAndCut(start.repeat(1_000_000 / start.length), 64 * 1024);
    redactSecrets(start.repeat(200_000 / start.length));
    const ms = performance.now() - started;
    assert.ok(ms < 15_000, `${start} took ${Math.round(ms)} ms`);
  }
});

test("masking JSON always leaves JSON, at any depth", () => {
  const pieces = ["postgres://u:p@h/db", "redis://:p\\w@h/0", 'mysql://u:p"q@h/d', "-----BEGIN PRIVATE KEY-----\nab\"c\\\n-----END PRIVATE KEY-----",
    '"', "'", "\\", "\\\"", "\n", " ", "@", "\u001b[31m", "}", "\u0000"];
  for (const a of pieces) for (const b of pieces) for (const c of pieces) {
    const inner = { text: a + b + c, tail: "kept" };
    let json = JSON.stringify(inner);
    for (let depth = 0; depth < 3; depth++) {
      let value = JSON.parse(redactSecrets(json));
      while (value.nested) value = JSON.parse(value.nested);
      assert.equal(value.tail, "kept", JSON.stringify(inner.text));
      json = JSON.stringify({ nested: json });
    }
  }
});

test("a backslash or a long password does not end a connection string early", () => {
  const long = "p".repeat(5000);
  for (const url of ["mysql://CORP\\root:hunter2pw@db.example/app", "postgres://app:pa\\new-secret@db/app", "postgres://u:p@h/db?password=x\\next-secret", `postgres://u:${long}@h/db`]) {
    assert.equal(maskText(`see ${url} now`), "see [REDACTED:connection-string] now", url.slice(0, 60));
    for (const json of [JSON.stringify({ a: `see ${url} now` }), JSON.stringify({ b: JSON.stringify({ a: `see ${url} now` }) })]) {
      const masked = redactSecrets(json);
      assert.ok(!/hunter2pw|new-secret|next-secret|pppp/.test(masked), masked.slice(0, 200));
      JSON.parse(masked);
    }
  }
  assert.equal(maskText("postgres://u:p@h/db\nnext line"), "[REDACTED:connection-string]\nnext line");
});

test("the letter of an escape is not the start of a token", () => {
  // In JSON these are \\npm_, \\bearer and \\rediss://, though the text has a newline, backspace or return.
  for (const text of ["x\npm_" + "a1B2".repeat(9), "x\bearer " + "a1B2".repeat(9), "x\rediss://u:p@h/0", "x\redis://u:p@h/0", "x\fglsa_" + "a1B2".repeat(9)]) {
    for (const json of [JSON.stringify({ a: text }), JSON.stringify({ a: [text, `"${text}"`] })])
      assert.equal(typeof JSON.parse(redactSecrets(json)), "object", json);
    assert.equal(typeof maskText(text), "string");
  }
});

test("an output full of keys leaves no partial key at the cut", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\n" + "MIIEabcd".repeat(200) + "\n-----END PRIVATE KEY-----\n";
  for (const count of [30, 60, 100, 400]) assert.ok(!maskAndCut(pem.repeat(count), 64 * 1024).includes("MIIE"), `${count} keys`);
});
