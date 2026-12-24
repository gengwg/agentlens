import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import "./fixtures.ts";

const { startMcpServer } = await import("../src/mcp.ts");

test("MCP rejects an oversized request body before parsing it", async () => {
  const server = startMcpServer(0);
  try {
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const postMalformed = (bytes: number) => fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(bytes),
    });

    const atLimit = await postMalformed(1_000_000);
    assert.equal(atLimit.status, 400, "the cap is inclusive");
    const oversized = await postMalformed(1_000_001);
    assert.equal(oversized.status, 413, "an oversized body is rejected before malformed JSON can be parsed");
    assert.deepEqual(await oversized.json(), { error: "request body too large" });
  } finally {
    server.close();
    await once(server, "close");
  }
});

// A web page can point its own host name at 127.0.0.1 and then read this port
// as its own origin; the Host header still gives it away.
test("MCP answers only to a local host name", async () => {
  const server = startMcpServer(0);
  try {
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const status = (host: string) => new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/mcp", method: "POST",
        headers: { host, "content-type": "application/json", accept: "application/json, text/event-stream" } },
        (res) => { res.resume(); resolve(res.statusCode!); });
      req.on("error", reject);
      req.end(body);
    });
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `LOCALHOST:${port}`]) assert.equal(await status(host), 200, host);
    for (const host of [`evil.example:${port}`, "evil.example", `localhost.evil.example:${port}`]) assert.equal(await status(host), 403, host);
  } finally {
    server.close();
    await once(server, "close");
  }
});
