/**
 * Cross-machine session history (read-only). Covers the shared-project guard,
 * the machine-wide privacy floor, list caps/clipping, transcript simplification
 * (text in full, tools collapsed), cursor paging and the per-page byte budget.
 * No network: every port is a fake.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSessionSummary,
  createSessionHistoryService,
  PEER_SESSION_SUMMARY_MAX_BYTES,
  simplifyMessages,
} from "./session-history.ts";

function makePorts(overrides = {}) {
  const projects = {
    "proj:shared": { id: "proj:shared", shared: true, roots: [] },
    "proj:private": { id: "proj:private", roots: [{ path: "/x" }] },
  };
  const sessions = [
    {
      id: "s1",
      projectId: "proj:shared",
      created: "2026-01-01T00:00:00Z",
      modified: "2026-01-03T00:00:00Z",
      messageCount: 4,
      firstMessage: "hello world",
      name: "My session",
    },
    {
      id: "s2",
      projectId: "proj:shared",
      created: "2026-01-01T00:00:00Z",
      modified: "2026-01-02T00:00:00Z",
      messageCount: 2,
      firstMessage: "x".repeat(300),
    },
    {
      id: "s3",
      projectId: "proj:private",
      created: "2026-01-01T00:00:00Z",
      modified: "2026-01-04T00:00:00Z",
      messageCount: 1,
      firstMessage: "secret",
    },
  ];
  const contexts = {
    s1: [
      { role: "user", content: "hello world" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "hi there" },
          { type: "toolCall", toolName: "read", toolCallId: "t1", input: {} },
        ],
      },
      { role: "toolResult", toolName: "read", isError: false, content: "file body" },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ],
  };
  return {
    allowSessionHistory: () => true,
    getProject: async (id) => projects[id] ?? null,
    listSessions: async () => sessions,
    resolveSessionPath: async (id) => (contexts[id] ? `/sessions/${id}.jsonl` : null),
    readContextMessages: (filePath) => contexts[filePath.replace("/sessions/", "").replace(".jsonl", "")] ?? [],
    ...overrides,
  };
}

test("list returns only shared-project sessions, newest first, clipped and capped", async () => {
  const svc = createSessionHistoryService(makePorts());
  const res = await svc.extras["peer.session.list"]("host-b", { projectId: "proj:shared" });
  assert.deepEqual(
    res.sessions.map((s) => s.id),
    ["s1", "s2"],
    "private-project session s3 never crosses",
  );
  assert.equal(res.sessions[0].name, "My session");
  assert.equal(res.sessions[1].firstMessage.length, 200, "firstMessage clipped to 200 chars");
  const capped = await svc.extras["peer.session.list"]("host-b", { projectId: "proj:shared", limit: 1 });
  assert.deepEqual(
    capped.sessions.map((s) => s.id),
    ["s1"],
  );
});

test("list refuses private projects and the machine-wide privacy floor", async () => {
  const svc = createSessionHistoryService(makePorts());
  await assert.rejects(
    () => svc.extras["peer.session.list"]("host-b", { projectId: "proj:private" }),
    /shared projects/,
  );
  const off = createSessionHistoryService(makePorts({ allowSessionHistory: () => false }));
  await assert.rejects(() => off.extras["peer.session.list"]("host-b", { projectId: "proj:shared" }), /disabled/);
});

test("context simplifies text in full and collapses tools to name/state", async () => {
  const svc = createSessionHistoryService(makePorts());
  const res = await svc.extras["peer.session.context"]("host-b", { sessionId: "s1" });
  assert.equal(res.totalMessages, 3);
  assert.equal(res.nextCursor, null);
  assert.deepEqual(res.messages[0], { role: "user", text: "hello world", tools: [] });
  assert.equal(res.messages[1].text, "hi there");
  assert.deepEqual(res.messages[1].tools, [{ name: "read", isError: false }]);
  assert.equal(res.messages[2].text, "done");
});

test("context pages by cursor and turn budget", async () => {
  const svc = createSessionHistoryService(makePorts());
  const p1 = await svc.extras["peer.session.context"]("host-b", { sessionId: "s1", maxTurns: 1 });
  assert.equal(p1.messages.length, 1);
  assert.equal(p1.nextCursor, "1");
  const p2 = await svc.extras["peer.session.context"]("host-b", { sessionId: "s1", cursor: "1", maxTurns: 1 });
  assert.equal(p2.messages[0].text, "hi there");
  assert.equal(p2.nextCursor, "2");
  const p3 = await svc.extras["peer.session.context"]("host-b", { sessionId: "s1", cursor: "2" });
  assert.equal(p3.messages[0].text, "done");
  assert.equal(p3.nextCursor, null);
});

test("context clips a single oversized message to the page byte budget", async () => {
  const svc = createSessionHistoryService(
    makePorts({
      listSessions: async () => [
        { id: "big", projectId: "proj:shared", created: "c", modified: "m", messageCount: 1, firstMessage: "big" },
      ],
      resolveSessionPath: async () => "/sessions/big.jsonl",
      readContextMessages: () => [{ role: "user", content: "y".repeat(5000) }],
    }),
  );
  const res = await svc.extras["peer.session.context"]("host-b", { sessionId: "big", maxBytes: 1024 });
  assert.equal(res.messages.length, 1);
  assert.equal(res.messages[0].truncated, true);
  assert.ok(res.messages[0].text.length <= 1024);
  assert.equal(res.nextCursor, null);
});

test("context refuses private, unknown and floor-off sessions", async () => {
  const svc = createSessionHistoryService(makePorts());
  await assert.rejects(() => svc.extras["peer.session.context"]("host-b", { sessionId: "s3" }), /shared projects/);
  await assert.rejects(() => svc.extras["peer.session.context"]("host-b", { sessionId: "nope" }), /not found/);
  const off = createSessionHistoryService(makePorts({ allowSessionHistory: () => false }));
  await assert.rejects(() => off.extras["peer.session.context"]("host-b", { sessionId: "s1" }), /disabled/);
});

test("simplifyMessages marks tool errors and joins text blocks", () => {
  const out = simplifyMessages([
    {
      role: "user",
      content: [
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "text", text: "run" },
        { type: "toolCall", toolName: "bash", toolCallId: "t", input: {} },
      ],
    },
    { role: "toolResult", toolName: "bash", isError: true, content: "boom" },
    { role: "custom", content: "ignored" },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].text, "a\nb");
  assert.deepEqual(out[1].tools, [{ name: "bash", isError: true }]);
});

test("summary extras build a bounded deterministic summary under the shared guard", async () => {
  const svc = createSessionHistoryService(makePorts());
  const res = await svc.extras["peer.session.summary"]("host-b", { sessionId: "s1" });
  assert.equal(res.projectId, "proj:shared");
  assert.equal(res.name, "My session");
  assert.equal(res.messageCount, 4);
  assert.ok(res.summary.includes("hello world"), "goal included");
  assert.ok(res.summary.includes("hi there"), "recent conversation included");
  assert.ok(res.summary.includes("read"), "tools used included");
  assert.ok(Buffer.byteLength(res.summary, "utf8") <= PEER_SESSION_SUMMARY_MAX_BYTES);
  await assert.rejects(() => svc.extras["peer.session.summary"]("host-b", { sessionId: "s3" }), /shared projects/);
  const off = createSessionHistoryService(makePorts({ allowSessionHistory: () => false }));
  await assert.rejects(() => off.extras["peer.session.summary"]("host-b", { sessionId: "s1" }), /disabled/);
});

test("buildSessionSummary clips to 32 KiB and keeps goal/latest/tools", () => {
  const messages = [
    { role: "user", text: `goal ${"x".repeat(20000)}`, tools: [] },
    { role: "assistant", text: `latest ${"y".repeat(20000)}`, tools: [{ name: "bash" }] },
  ];
  const summary = buildSessionSummary(messages, { id: "s", messageCount: 2 });
  assert.ok(Buffer.byteLength(summary, "utf8") <= PEER_SESSION_SUMMARY_MAX_BYTES);
  assert.ok(summary.includes("# Session summary"));
  assert.ok(summary.includes("bash"));
});
