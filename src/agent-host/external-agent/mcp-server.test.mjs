import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const {
  ExternalAgentMcpServer,
  MAX_RESULT_CHARS,
  MAX_STRUCTURED_CONTENT_BYTES,
  createDefaultExternalAgentTools,
  shapeToolResult,
  tokenMatches,
} = await importTestBundle("external-agent-mcp-server", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: [
      'export { ExternalAgentMcpServer, MAX_RESULT_CHARS, MAX_STRUCTURED_CONTENT_BYTES, shapeToolResult, tokenMatches } from "./mcp-server.ts";',
      'export { createDefaultExternalAgentTools } from "./capabilities.ts";',
    ].join("\n"),
  },
});

const { fetch } = globalThis;
const TOKEN = "t";

async function startServer(t, extraTools = []) {
  const server = new ExternalAgentMcpServer({
    token: TOKEN,
    version: "1.2.3",
    tools: [...createDefaultExternalAgentTools().tools, ...extraTools],
  });
  const { port, url } = await server.start(0);
  t.after(() => server.stop());
  return { server, url, base: `http://127.0.0.1:${port}` };
}

function rpc(url, body, extraHeaders = {}) {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
      ...extraHeaders,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("401 without or with a wrong token", async (t) => {
  const { url } = await startServer(t);
  const noToken = await fetch(url, { method: "POST", body: "{}" });
  assert.equal(noToken.status, 401);
  const wrong = await rpc(url, { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: "Bearer wrong" });
  assert.equal(wrong.status, 401);
  const error = await wrong.json();
  assert.equal(error.error.code, -32001);
  assert.equal(error.error.message, "unauthorized");
});

test("initialize negotiates the protocol version and sets the header", async (t) => {
  const { url } = await startServer(t);
  const res = await rpc(url, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "0" } },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("mcp-protocol-version"), "2025-11-25");
  const body = await res.json();
  assert.equal(body.result.protocolVersion, "2025-11-25");
  assert.deepEqual(body.result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(body.result.serverInfo, { name: "pi-desktop-external-agent", version: "1.2.3" });

  const fallback = await rpc(url, {
    jsonrpc: "2.0",
    id: 2,
    method: "initialize",
    params: { protocolVersion: "1999-01-01" },
  });
  assert.equal((await fallback.json()).result.protocolVersion, "2025-06-18");

  const ping = await rpc(url, { jsonrpc: "2.0", id: 3, method: "ping" });
  assert.deepEqual((await ping.json()).result, {});

  const notify = await rpc(url, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(notify.status, 202);
  assert.equal(await notify.text(), "");
});

test("tools/list includes pi_capabilities and tools/call returns shaped text", async (t) => {
  const { url } = await startServer(t);
  const list = await rpc(url, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tools = (await list.json()).result.tools;
  assert.ok(tools.some((tool) => tool.name === "pi_capabilities"));

  const call = await rpc(url, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "pi_capabilities", arguments: {} },
  });
  const result = (await call.json()).result;
  assert.equal(result.content[0].type, "text");
  assert.match(result.content[0].text, /delegate/i);
  assert.equal(typeof result.structuredContent.text, "string");
});

test("progress SSE frames arrive before the final result frame", async (t) => {
  const { url } = await startServer(t, [
    {
      name: "pi_progress_probe",
      description: "Reports progress twice then completes",
      inputSchema: { type: "object", properties: {} },
      handler: (_args, ctx) => {
        ctx.reportProgress({ progress: 1, total: 2, message: "halfway" });
        ctx.reportProgress({ progress: 2, total: 2 });
        return { sessionId: "s-1", done: true };
      },
    },
  ]);
  const res = await rpc(url, {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "pi_progress_probe", arguments: {}, _meta: { progressToken: "tok-1" } },
  });
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const text = await res.text();
  const frames = text
    .split("\n\n")
    .filter(Boolean)
    .map((frame) => JSON.parse(frame.replace(/^event: message\ndata: /, "")));
  assert.equal(frames.length, 3);
  assert.equal(frames[0].method, "notifications/progress");
  assert.equal(frames[0].params.progressToken, "tok-1");
  assert.equal(frames[0].params.progress, 1);
  assert.equal(frames[1].params.progress, 2);
  assert.equal(frames[2].id, 7);
  assert.equal(frames[2].result.structuredContent.sessionId, "s-1");
});

test("unknown tool is an isError result; unknown method and arrays are JSON-RPC errors", async (t) => {
  const { url } = await startServer(t);
  const unknownTool = await rpc(url, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "pi_nope", arguments: {} },
  });
  const toolResult = (await unknownTool.json()).result;
  assert.equal(toolResult.isError, true);
  assert.match(toolResult.content[0].text, /unknown tool/);

  const unknownMethod = await rpc(url, { jsonrpc: "2.0", id: 2, method: "resources/list" });
  assert.equal((await unknownMethod.json()).error.code, -32601);

  const badParams = await rpc(url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: {} });
  assert.equal((await badParams.json()).error.code, -32602);

  const arrayBody = await rpc(url, [{ jsonrpc: "2.0", id: 4, method: "ping" }]);
  assert.equal((await arrayBody.json()).error.code, -32600);
});

test("GET is 405, DELETE is 200, healthz needs no auth", async (t) => {
  const { url, base } = await startServer(t);
  const get = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST, DELETE");

  const del = await fetch(url, { method: "DELETE", headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(del.status, 200);
  assert.deepEqual(await del.json(), {});

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
});

test("refuses a non-loopback host", async () => {
  const server = new ExternalAgentMcpServer({ token: TOKEN, version: "1.0.0" });
  await assert.rejects(server.start(0, "0.0.0.0"), /non-loopback/);
});

test("client disconnect aborts the running tool (handler observes ctx.signal)", async (t) => {
  let entered;
  const enteredPromise = new Promise((resolve) => (entered = resolve));
  let abortedPromiseResolve;
  const abortedPromise = new Promise((resolve) => (abortedPromiseResolve = resolve));
  const { url } = await startServer(t, [
    {
      name: "pi_wait_abort",
      description: "Blocks until ctx.signal aborts",
      inputSchema: { type: "object", properties: {} },
      handler: async (_args, ctx) => {
        entered();
        await new Promise((resolve) => {
          if (ctx.signal.aborted) return resolve();
          ctx.signal.addEventListener("abort", resolve, { once: true });
          setTimeout(resolve, 5000);
        });
        if (ctx.signal.aborted) abortedPromiseResolve();
        return { aborted: ctx.signal.aborted };
      },
    },
  ]);
  const client = new globalThis.AbortController();
  const pending = fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "pi_wait_abort", arguments: {} },
    }),
    signal: client.signal,
  }).catch((error) => error);
  await enteredPromise;
  client.abort();
  await pending;
  const aborted = await Promise.race([
    abortedPromise.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
  ]);
  assert.equal(aborted, true);
});

test("restart on same port with an open SSE stream", async (t) => {
  const hanging = {
    name: "pi_sse_hang",
    description: "Reports progress then blocks until aborted",
    inputSchema: { type: "object", properties: {} },
    handler: async (_args, ctx) => {
      ctx.reportProgress({ progress: 1, total: 2, message: "working" });
      await new Promise((resolve) => {
        ctx.signal.addEventListener("abort", resolve, { once: true });
        setTimeout(resolve, 10000);
      });
      return { done: true };
    },
  };
  const server = new ExternalAgentMcpServer({ token: TOKEN, version: "1.2.3", tools: [hanging] });
  t.after(async () => {
    await server.stop().catch(() => {});
  });
  const { port, url } = await server.start(0);

  const client = new globalThis.AbortController();
  t.after(() => client.abort());
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "pi_sse_hang", arguments: {}, _meta: { progressToken: "tok" } },
    }),
    signal: client.signal,
  });
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.match(new globalThis.TextDecoder().decode(first.value), /notifications\/progress/);

  // Stop while the SSE stream is held open, then restart on the same port.
  await server.stop();
  const restarted = new ExternalAgentMcpServer({ token: TOKEN, version: "1.2.3", tools: [hanging] });
  t.after(async () => {
    await restarted.stop().catch(() => {});
  });
  const again = await restarted.start(port);
  assert.equal(again.port, port);
  const health = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(health.status, 200);
  await restarted.stop();
});

test("shapeToolResult truncates at 10 KiB with a marker and pointer", () => {
  const long = "x".repeat(50_000);
  const shaped = shapeToolResult({ sessionId: "abc", payload: long });
  assert.ok(shaped.content[0].text.length <= MAX_RESULT_CHARS);
  assert.match(shaped.content[0].text, /…\d+ chars truncated…/);
  assert.match(shaped.content[0].text, /\[pointer: sessionId=abc\]/);
  // Structured string fields are capped individually, well under the text cap.
  assert.ok(shaped.structuredContent.payload.length <= 4096);
  const errored = shapeToolResult(new Error("boom"));
  assert.equal(errored.isError, true);
  assert.equal(errored.content[0].text, "boom");
});

test("413 on a body larger than 1 MiB", async (t) => {
  const { url } = await startServer(t);
  const big = "x".repeat(1024 * 1024 + 1);
  const res = await rpc(url, big);
  assert.equal(res.status, 413);
});

test("GET and DELETE /mcp without a token return 401", async (t) => {
  const { url } = await startServer(t);
  const get = await fetch(url, { method: "GET" });
  assert.equal(get.status, 401);
  const del = await fetch(url, { method: "DELETE" });
  assert.equal(del.status, 401);
});

test("nested structuredContent strings are capped recursively within the total budget", () => {
  const big = "y".repeat(50_000);
  const shaped = shapeToolResult({
    sessionId: "s-1",
    result: {
      sessions: [
        { id: "a", text: big },
        { id: "b", text: big },
      ],
    },
  });
  assert.ok(shaped.structuredContent, "structuredContent kept");
  const serialized = JSON.stringify(shaped.structuredContent);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= MAX_STRUCTURED_CONTENT_BYTES, `budget: ${serialized.length}`);
  for (const session of shaped.structuredContent.result.sessions) {
    assert.ok(session.text.length <= 4096, "nested string capped");
  }
  assert.match(shaped.structuredContent.result.sessions[0].text, /chars truncated/);
});

test("oversized nested arrays are replaced by a truncated copy within budget", () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: i, text: "z".repeat(2000) }));
  const shaped = shapeToolResult({ sessionId: "s-2", result: { rows } });
  assert.ok(shaped.structuredContent, "structuredContent kept after array truncation");
  const serialized = JSON.stringify(shaped.structuredContent);
  assert.ok(Buffer.byteLength(serialized, "utf8") <= MAX_STRUCTURED_CONTENT_BYTES);
  const rowsOut = shaped.structuredContent.result.rows;
  assert.equal(rowsOut.truncated, true);
  assert.ok(rowsOut.dropped > 0);
  assert.ok(Array.isArray(rowsOut.items));
  assert.ok(rowsOut.items.length < rows.length);
  assert.equal(rowsOut.items.length + rowsOut.dropped, rows.length);
});

test("tokenMatches is false for unequal lengths and true for equal tokens", () => {
  assert.equal(tokenMatches("abc", "abc"), true);
  assert.equal(tokenMatches("abc", "abcd"), false);
  assert.equal(tokenMatches("abcd", "abc"), false);
  assert.equal(tokenMatches("", "x"), false);
});
