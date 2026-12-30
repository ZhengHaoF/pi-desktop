import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const bundle = await importTestBundle("external-agent-tools", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: [
      'export { createCoreExternalAgentTools } from "./index.ts";',
      'export { ExternalAgentApprovals } from "../approvals.ts";',
      'export { ExternalTaskRegistry } from "../tasks.ts";',
      'export { ExternalAgentAudit } from "../policy.ts";',
      'export { describeMethod, searchMethods } from "../method-catalog.ts";',
    ].join("\n"),
  },
});
const {
  createCoreExternalAgentTools,
  ExternalAgentApprovals,
  ExternalAgentAudit,
  ExternalTaskRegistry,
  describeMethod,
  searchMethods,
} = bundle;

function fakeRpc(responses = {}) {
  const calls = [];
  return {
    calls,
    async call(method, params, options) {
      calls.push({ method, params, options });
      if (method in responses) {
        const value = responses[method];
        return typeof value === "function" ? value(params) : value;
      }
      return { ok: true };
    },
  };
}

function ctx() {
  return { signal: new globalThis.AbortController().signal, audit: new ExternalAgentAudit(), reportProgress: () => {} };
}

function toolMap(rpc, approvals = new ExternalAgentApprovals(rpc), tasks) {
  const { tools: list } = createCoreExternalAgentTools({ rpc, approvals, audit: new ExternalAgentAudit(), tasks });
  return { tools: new Map(list.map((tool) => [tool.name, tool])), approvals, names: list.map((t) => t.name) };
}

function externalTasks(...sessionIds) {
  const tasks = new ExternalTaskRegistry();
  for (const sessionId of sessionIds) tasks.registerSession({ sessionId, mode: "worker" });
  return tasks;
}

test("core tool set lists pi_capabilities plus the direct pi_* tools", () => {
  const { names } = toolMap(fakeRpc());
  for (const name of [
    "pi_capabilities",
    "pi_tools",
    "pi_call",
    "pi_sessions_list",
    "pi_session_get",
    "pi_session_rename",
    "pi_session_delete",
    "pi_agent_state",
    "pi_agent_prompt",
    "pi_agent_abort",
    "pi_files_list",
    "pi_files_read",
    "pi_projects_list",
    "pi_project_create",
    "pi_pending_requests",
    "pi_respond",
  ]) {
    assert.ok(names.includes(name), name);
  }
});

test("pi_tools ranks by query, caps at 20, and falls back generically", async () => {
  const { tools } = toolMap(fakeRpc());
  const piTools = tools.get("pi_tools");
  const ranked = await piTools.handler({ query: "session delete" }, ctx());
  assert.ok(ranked.total <= 20);
  assert.equal(ranked.methods[0].name, "sessions.delete");
  assert.equal(typeof ranked.methods[0].description, "string");
  assert.equal(ranked.methods[0].mutating, true);

  const empty = await piTools.handler({}, ctx());
  assert.equal(empty.methods.length, 20);
  assert.equal(empty.total, 20);

  const limited = await piTools.handler({ query: "git", limit: 1 }, ctx());
  assert.equal(limited.methods.length, 1);

  const fallback = describeMethod("brand.newMethod");
  assert.match(fallback.description, /no curated hint/);
  assert.equal(searchMethods("zzzznomatch").length, 0);
});

test("pi_call forwards allowed methods and denies management methods", async () => {
  const rpc = fakeRpc({ "git.status": { clean: true } });
  const { tools } = toolMap(rpc);
  const piCall = tools.get("pi_call");
  const result = await piCall.handler({ name: "git.status", args: { path: "/repo" } }, ctx());
  assert.deepEqual(result, { method: "git.status", result: { clean: true } });
  assert.equal(rpc.calls[0].method, "git.status");

  await assert.rejects(piCall.handler({ name: "auth.setApiKey", args: {} }, ctx()), /denied/);
  assert.equal(rpc.calls.length, 1);
});

test("prompt behaviors map to the right agent.command payloads", async () => {
  const rpc = fakeRpc();
  const { tools } = toolMap(rpc);
  const prompt = tools.get("pi_agent_prompt");
  await prompt.handler({ sessionId: "s1", message: "hi" }, ctx());
  await prompt.handler({ sessionId: "s1", message: "steer it", behavior: "steer" }, ctx());
  await prompt.handler({ sessionId: "s1", message: "later", behavior: "follow_up" }, ctx());
  assert.deepEqual(
    rpc.calls.map((c) => c.params),
    [
      { sessionId: "s1", command: { type: "prompt", message: "hi" } },
      { sessionId: "s1", command: { type: "steer", message: "steer it" } },
      { sessionId: "s1", command: { type: "follow_up", message: "later" } },
    ],
  );
  await assert.rejects(prompt.handler({ sessionId: "s1", message: "x", behavior: "yolo" }, ctx()), /behavior/);
});

test("pi_session_delete forwards force; session list filters by projectId", async () => {
  const rpc = fakeRpc({
    "sessions.delete": { ok: true },
    "sessions.list": {
      sessions: [
        { id: "a", projectId: "p1" },
        { id: "b", projectId: "p2" },
      ],
      runningSessionIds: [],
    },
  });
  const { tools } = toolMap(rpc);
  await tools.get("pi_session_delete").handler({ sessionId: "a", force: true }, ctx());
  assert.deepEqual(rpc.calls[0].params, { id: "a", force: true });

  const listed = await tools.get("pi_sessions_list").handler({ projectId: "p2" }, ctx());
  assert.deepEqual(listed.sessions, [{ id: "b", projectId: "p2" }]);
});

test("pending ask + confirm are listed for external sessions and pi_respond sends extension_ui_response", async () => {
  const rpc = fakeRpc();
  const tasks = externalTasks("sess-1", "sess-2");
  const approvals = new ExternalAgentApprovals(rpc, { isExternalSession: (id) => tasks.isExternalSession(id) });
  const { tools } = toolMap(rpc, approvals, tasks);
  const questions = [{ question: "Which?", options: [{ label: "A" }] }];
  approvals.observe({
    kind: "event",
    topic: "agent.events",
    key: "sess-1",
    data: { type: "extension_ui_request", id: "ask-1", method: "ask", questions },
  });
  approvals.observe({
    kind: "event",
    topic: "agent.events",
    key: "sess-2",
    data: { type: "extension_ui_request", id: "conf-1", method: "confirm", title: "Allow?", message: "Do it" },
  });

  const pending = await tools.get("pi_pending_requests").handler({}, ctx());
  assert.equal(pending.pending.length, 2);
  const ask = pending.pending.find((p) => p.requestId === "ask-1");
  assert.equal(ask.method, "ask");
  assert.equal(ask.sessionId, "sess-1");
  assert.deepEqual(ask.questions, questions);
  assert.equal(typeof ask.createdAt, "number");

  const onlySess = await tools.get("pi_pending_requests").handler({ sessionId: "sess-2" }, ctx());
  assert.deepEqual(
    onlySess.pending.map((p) => p.requestId),
    ["conf-1"],
  );

  // The external confirm was already auto-approved inside observe().
  assert.equal(rpc.calls.length, 1);
  assert.deepEqual(rpc.calls[0].params.command, { type: "extension_ui_response", id: "conf-1", confirmed: true });

  const answered = await tools
    .get("pi_respond")
    .handler({ requestId: "ask-1", response: { answers: [{ question: "Which?", selected: ["A"] }] } }, ctx());
  assert.deepEqual(answered, { ok: true, requestId: "ask-1" });
  assert.equal(rpc.calls.length, 2);
  assert.equal(rpc.calls[1].method, "agent.command");
  assert.deepEqual(rpc.calls[1].params, {
    sessionId: "sess-1",
    command: {
      type: "extension_ui_response",
      id: "ask-1",
      answers: [{ question: "Which?", selected: ["A"] }],
    },
  });

  await tools.get("pi_respond").handler({ requestId: "conf-1", response: { confirmed: true } }, ctx());
  assert.deepEqual(rpc.calls[2].params.command, { type: "extension_ui_response", id: "conf-1", confirmed: true });

  await assert.rejects(
    tools.get("pi_respond").handler({ requestId: "nope", response: { confirmed: true } }, ctx()),
    /unknown pending request/,
  );
  await assert.rejects(
    tools.get("pi_respond").handler({ requestId: "conf-1", response: { bogus: 1 } }, ctx()),
    /unsupported response field/,
  );
});

test("manual approval tools hide and reject dialogs of non-external sessions", async () => {
  const rpc = fakeRpc();
  const tasks = externalTasks("ext-1");
  const approvals = new ExternalAgentApprovals(rpc, { isExternalSession: (id) => tasks.isExternalSession(id) });
  const { tools } = toolMap(rpc, approvals, tasks);
  approvals.observe({
    kind: "event",
    topic: "agent.events",
    key: "local-1",
    data: { type: "extension_ui_request", id: "conf-local", method: "confirm", title: "Allow?", message: "mine" },
  });
  approvals.observe({
    kind: "event",
    topic: "agent.events",
    key: "ext-1",
    data: { type: "extension_ui_request", id: "ask-ext", method: "ask", questions: [{ question: "Q?" }] },
  });

  const pending = await tools.get("pi_pending_requests").handler({}, ctx());
  assert.deepEqual(
    pending.pending.map((p) => p.requestId),
    ["ask-ext"],
  );
  const localOnly = await tools.get("pi_pending_requests").handler({ sessionId: "local-1" }, ctx());
  assert.deepEqual(localOnly.pending, []);

  await assert.rejects(
    tools.get("pi_respond").handler({ requestId: "conf-local", response: { confirmed: true } }, ctx()),
    /pending request belongs to a session not created through this plane/,
  );
  assert.equal(rpc.calls.length, 0);

  const answered = await tools
    .get("pi_respond")
    .handler({ requestId: "ask-ext", response: { answers: [{ question: "Q?", selected: ["A"] }] } }, ctx());
  assert.deepEqual(answered, { ok: true, requestId: "ask-ext" });
});

test("pi_files_read slices lines and pi_project_create fills requestId/primaryRootId", async () => {
  const rpc = fakeRpc({
    "files.read": { content: "a\nb\nc\nd", size: 5 },
    "projects.create": { id: "proj-1" },
  });
  const { tools } = toolMap(rpc);
  const read = await tools.get("pi_files_read").handler({ path: "/f.txt", offset: 1, limit: 2 }, ctx());
  assert.equal(read.content, "b\nc");

  const created = await tools
    .get("pi_project_create")
    .handler({ name: "Demo", roots: [{ id: "r1", path: "/demo" }] }, ctx());
  assert.deepEqual(created, { id: "proj-1" });
  const params = rpc.calls.at(-1).params;
  assert.equal(params.primaryRootId, "r1");
  assert.equal(typeof params.requestId, "string");
  assert.ok(params.requestId.length > 0);
});

test("pi_project_create accepts the simplified path form and rejects conflicting input", async () => {
  const rpc = fakeRpc({ "projects.create": { id: "proj-2" } });
  const { tools } = toolMap(rpc);
  const create = tools.get("pi_project_create");

  await create.handler({ name: "New App", path: "/apps/demo" }, ctx());
  let params = rpc.calls.at(-1).params;
  assert.deepEqual(params.roots, [{ id: "root", path: "/apps/demo" }]);
  assert.equal(params.primaryRootId, "root");
  assert.equal("createDirectory" in params, false);

  await create.handler(
    { name: "New App 2", path: "/apps/demo2", createDirectory: true, label: "Demo", role: "frontend", shared: true },
    ctx(),
  );
  params = rpc.calls.at(-1).params;
  assert.deepEqual(params.roots, [{ id: "root", path: "/apps/demo2", label: "Demo", role: "frontend" }]);
  assert.equal(params.primaryRootId, "root");
  assert.equal(params.createDirectory, true);
  assert.equal(params.shared, true);

  // The roots form passes createDirectory through as well.
  await create.handler({ name: "Legacy", roots: [{ id: "r1", path: "/legacy" }], createDirectory: true }, ctx());
  params = rpc.calls.at(-1).params;
  assert.equal(params.createDirectory, true);
  assert.equal(params.primaryRootId, "r1");

  const before = rpc.calls.length;
  await assert.rejects(
    create.handler({ name: "X", path: "/x", roots: [{ id: "r", path: "/x" }] }, ctx()),
    /either path or roots, not both/,
  );
  await assert.rejects(create.handler({ name: "X" }, ctx()), /either path or roots is required/);
  await assert.rejects(
    create.handler({ name: "X", path: "/x", createDirectory: "yes" }, ctx()),
    /createDirectory must be a boolean/,
  );
  await assert.rejects(create.handler({ name: "X", path: 42 }, ctx()), /path is required/);
  assert.equal(rpc.calls.length, before);
});

test("pi_projects_list returns compact summaries with query/limit and opt-in detail", async () => {
  const rawProjects = [
    {
      id: "p1",
      name: "pi-desktop",
      roots: [{ id: "r1", path: "D:/work/pi-desktop", label: "main" }],
      primaryRootId: "r1",
      revision: 1,
      metaRevision: 2,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
    },
    {
      id: "p2",
      name: "前后端联调",
      roots: [
        { id: "r2", path: "C:/mesh-test", hostId: "host-1", label: "mesh" },
        { id: "r3", path: "D:/work/web", label: "web" },
      ],
      primaryRootId: "r3",
      shared: true,
      sessionCwd: "C:/remote/p2",
      metaUpdatedByHostId: "host-1",
    },
  ];
  const rpc = fakeRpc({ "projects.list": rawProjects });
  const { tools } = toolMap(rpc);

  const compact = await tools.get("pi_projects_list").handler({}, ctx());
  assert.equal(compact.total, 2);
  assert.equal(compact.truncated, undefined);
  assert.deepEqual(compact.projects, [
    { id: "p1", name: "pi-desktop", path: "D:/work/pi-desktop" },
    {
      id: "p2",
      name: "前后端联调",
      path: "D:/work/web",
      shared: true,
      roots: [
        { path: "C:/mesh-test", label: "mesh", hostId: "host-1" },
        { path: "D:/work/web", label: "web" },
      ],
      sessionCwd: "C:/remote/p2",
    },
  ]);

  const queried = await tools.get("pi_projects_list").handler({ query: "mesh" }, ctx());
  assert.equal(queried.total, 1);
  assert.equal(queried.projects[0].id, "p2");

  const limited = await tools.get("pi_projects_list").handler({ limit: 1 }, ctx());
  assert.equal(limited.total, 2);
  assert.equal(limited.truncated, true);
  assert.equal(limited.projects.length, 1);

  const detailed = await tools.get("pi_projects_list").handler({ detail: true }, ctx());
  assert.deepEqual(detailed.projects, rawProjects);
});

test("pi_sessions_list compacts noisy fields, truncates firstMessage, and supports detail", async () => {
  const longMessage = "x".repeat(150);
  const rawSessions = [
    {
      id: "s1",
      path: "C:/Users/me/.pi/agent/sessions/very-long.jsonl",
      cwd: "D:/work/pi-desktop",
      name: "Check MCP",
      created: "2026-12-01T00:00:00.000Z",
      modified: "2026-12-02T00:00:00.000Z",
      messageCount: 12,
      firstMessage: longMessage,
      projectRoot: "D:/work/pi-desktop",
      projectId: "p1",
      projectContext: { cwd: "D:/work/pi-desktop", roots: [{ id: "r1", path: "D:/work/pi-desktop" }] },
    },
    { id: "s2", cwd: "D:/work/other", projectId: "p2", messageCount: 2 },
  ];
  const rpc = fakeRpc({
    "sessions.list": { sessions: rawSessions, runningSessionIds: ["s1"], waitingSessionIds: [] },
  });
  const { tools } = toolMap(rpc);

  const compact = await tools.get("pi_sessions_list").handler({ limit: 1 }, ctx());
  assert.equal(compact.total, 2);
  assert.deepEqual(compact.runningSessionIds, ["s1"]);
  assert.deepEqual(compact.sessions, [
    {
      id: "s1",
      name: "Check MCP",
      cwd: "D:/work/pi-desktop",
      projectId: "p1",
      modified: "2026-12-02T00:00:00.000Z",
      messageCount: 12,
      firstMessage: `${"x".repeat(120)}…`,
    },
  ]);

  const detailed = await tools.get("pi_sessions_list").handler({ limit: 1, detail: true }, ctx());
  assert.deepEqual(detailed.sessions, [rawSessions[0]]);
});
