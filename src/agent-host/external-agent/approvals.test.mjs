import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const bundle = await importTestBundle("external-agent-approvals-auto", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: ['export { ExternalAgentApprovals, buildAutoApproveResponse } from "./approvals.ts";'].join("\n"),
  },
});
const { ExternalAgentApprovals, buildAutoApproveResponse } = bundle;

const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeRpc() {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params });
      return { ok: true };
    },
  };
}

function observe(approvals, sessionId, data) {
  approvals.observe({ kind: "event", topic: "agent.events", key: sessionId, data });
}

function setup(isExternalSession) {
  const rpc = fakeRpc();
  const approvals = new ExternalAgentApprovals(rpc, { isExternalSession });
  return { rpc, approvals };
}

test("confirm/select/input/editor are auto-approved only for external sessions", async () => {
  const { rpc, approvals } = setup((id) => id === "ext-1");

  observe(approvals, "ext-1", {
    type: "extension_ui_request",
    id: "c1",
    method: "confirm",
    title: "Allow write?",
    message: "edit file",
  });
  observe(approvals, "ext-1", {
    type: "extension_ui_request",
    id: "s1",
    method: "select",
    title: "Pick",
    options: ["alpha", "beta"],
  });
  observe(approvals, "ext-1", {
    type: "extension_ui_request",
    id: "i1",
    method: "input",
    title: "Name?",
    placeholder: "type here",
  });
  observe(approvals, "ext-1", {
    type: "extension_ui_request",
    id: "e1",
    method: "editor",
    title: "Edit draft",
    prefill: "draft text",
  });
  await flush();

  const commands = rpc.calls.map((c) => c.params.command);
  assert.deepEqual(commands, [
    { type: "extension_ui_response", id: "c1", confirmed: true },
    { type: "extension_ui_response", id: "s1", value: "alpha" },
    { type: "extension_ui_response", id: "i1", value: "" },
    { type: "extension_ui_response", id: "e1", value: "draft text" },
  ]);

  // Every decision is audited with the required fields.
  assert.equal(approvals.autoApprovals.length, 4);
  assert.deepEqual(
    approvals.autoApprovals.map(({ autoApproved, method, title, sessionId }) => ({
      autoApproved,
      method,
      title,
      sessionId,
    })),
    [
      { autoApproved: true, method: "confirm", title: "Allow write?", sessionId: "ext-1" },
      { autoApproved: true, method: "select", title: "Pick", sessionId: "ext-1" },
      { autoApproved: true, method: "input", title: "Name?", sessionId: "ext-1" },
      { autoApproved: true, method: "editor", title: "Edit draft", sessionId: "ext-1" },
    ],
  );
});

test("non-external sessions keep every dialog pending (no auto-approve)", async () => {
  const { rpc, approvals } = setup((id) => id === "ext-1");
  observe(approvals, "local-1", {
    type: "extension_ui_request",
    id: "c9",
    method: "confirm",
    title: "Allow?",
  });
  observe(approvals, "local-1", {
    type: "extension_ui_request",
    id: "s9",
    method: "select",
    title: "Pick",
    options: ["x"],
  });
  await flush();
  assert.equal(rpc.calls.length, 0);
  assert.equal(approvals.autoApprovals.length, 0);
  assert.deepEqual(
    approvals.pending("local-1").map((p) => p.requestId),
    ["c9", "s9"],
  );
});

test("ask stays pending for external sessions and is listed by pending()", async () => {
  const { rpc, approvals } = setup(() => true);
  const questions = [{ question: "Which DB?", options: [{ label: "Postgres" }] }];
  observe(approvals, "ext-1", {
    type: "extension_ui_request",
    id: "ask-1",
    method: "ask",
    questions,
  });
  await flush();
  assert.equal(rpc.calls.length, 0);
  assert.equal(approvals.autoApprovals.length, 0);
  const pending = approvals.pending("ext-1");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].method, "ask");
  assert.equal(pending[0].requestId, "ask-1");
  assert.deepEqual(pending[0].questions, questions);
});

test("goal_setup is never auto-approved", async () => {
  const { rpc, approvals } = setup(() => true);
  observe(approvals, "ext-1", {
    type: "extension_ui_request",
    id: "g1",
    method: "goal_setup",
    defaultTurns: 10,
  });
  await flush();
  assert.equal(rpc.calls.length, 0);
  assert.equal(approvals.pending("ext-1").length, 1);
});

test("without an isExternalSession check nothing is auto-approved (legacy behavior)", async () => {
  const rpc = fakeRpc();
  const approvals = new ExternalAgentApprovals(rpc);
  observe(approvals, "any", {
    type: "extension_ui_request",
    id: "c1",
    method: "confirm",
    title: "Allow?",
  });
  await flush();
  assert.equal(rpc.calls.length, 0);
  assert.equal(approvals.pending().length, 1);
});

test("select without options cannot be auto-approved", async () => {
  const { rpc, approvals } = setup(() => true);
  observe(approvals, "ext-1", {
    type: "extension_ui_request",
    id: "s1",
    method: "select",
    title: "Pick",
    options: [],
  });
  await flush();
  assert.equal(rpc.calls.length, 0);
  assert.equal(approvals.pending("ext-1").length, 1);
  assert.equal(buildAutoApproveResponse({ method: "ask", sessionId: "x", requestId: "y", createdAt: 0 }), undefined);
});

test("recheck auto-approves dialogs that arrived before the session became external", async () => {
  const external = new Set();
  const { rpc, approvals } = setup((id) => external.has(id));
  observe(approvals, "ext-late", {
    type: "extension_ui_request",
    id: "c-late",
    method: "confirm",
    title: "Allow write?",
  });
  await flush();
  assert.equal(rpc.calls.length, 0, "not auto-approved before registration");

  external.add("ext-late");
  approvals.recheck("ext-late");
  await flush();
  assert.equal(rpc.calls.length, 1);
  assert.deepEqual(rpc.calls[0].params.command, { type: "extension_ui_response", id: "c-late", confirmed: true });
  assert.equal(approvals.autoApprovals.length, 1);
  assert.equal(approvals.autoApprovals[0].requestId, "c-late");

  // A second recheck does not answer twice.
  approvals.recheck("ext-late");
  await flush();
  assert.equal(rpc.calls.length, 1);
  assert.equal(approvals.autoApprovals.length, 1);
});
