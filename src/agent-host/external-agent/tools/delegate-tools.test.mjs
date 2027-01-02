import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const bundle = await importTestBundle("external-agent-delegate-tools", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: [
      'export { createDelegateTools } from "./delegate-tools.ts";',
      'export { ExternalAgentApprovals } from "../approvals.ts";',
      'export { ExternalTaskRegistry } from "../tasks.ts";',
      'export { ExternalAgentAudit } from "../policy.ts";',
      'export { buildWorkerInitialPrompt, parseWorkerHandoff } from "../../worker-session-runner.ts";',
    ].join("\n"),
  },
});
const {
  createDelegateTools,
  ExternalAgentApprovals,
  ExternalTaskRegistry,
  ExternalAgentAudit,
  buildWorkerInitialPrompt,
  parseWorkerHandoff,
} = bundle;

const handoffText = (body) => `Done with the work.\n\n<handoff>${JSON.stringify(body)}</handoff>`;

function fakeRpc() {
  const calls = [];
  const eventHandlers = new Set();
  let sessionSeq = 0;
  const state = {
    runningBySession: new Map(),
    lastTextBySession: new Map(),
    /** Full `sessions.context` message window override (retry/error shapes). */
    messagesBySession: new Map(),
    /** Current session model reported by `agent.state` (fallback checks). */
    modelBySession: new Map(),
    /** When set, `agent.command` rejects (fallback continuation failure). */
    commandError: null,
  };
  return {
    calls,
    state,
    emit(event) {
      for (const handler of [...eventHandlers]) handler(event);
    },
    handlerCount() {
      return eventHandlers.size;
    },
    onEvents(handler) {
      eventHandlers.add(handler);
      return () => eventHandlers.delete(handler);
    },
    async call(method, params) {
      calls.push({ method, params });
      switch (method) {
        case "agent.new":
          return { sessionId: `sess-${++sessionSeq}` };
        case "agent.state": {
          const model = state.modelBySession.get(params.sessionId);
          return {
            running: state.runningBySession.get(params.sessionId) ?? false,
            ...(model ? { state: { model } } : {}),
          };
        }
        case "sessions.context": {
          const override = state.messagesBySession.get(params.id);
          if (override) return { context: { messages: override } };
          const text = state.lastTextBySession.get(params.id) ?? "";
          return {
            context: {
              messages: text
                ? [{ role: "assistant", content: [{ type: "text", text }] }]
                : [{ role: "user", content: [{ type: "text", text: "task" }] }],
            },
          };
        }
        case "system.defaultCwd":
          return { cwd: "/tmp/default-cwd" };
        case "agent.command":
          if (state.commandError) throw new Error(state.commandError);
          return { ok: true };
        default:
          return { ok: true };
      }
    },
  };
}

async function flushUntil(predicate, attempts = 50) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(predicate(), "flushUntil predicate never became true");
}

function setup(overrides = {}) {
  const rpc = fakeRpc();
  const tasks = new ExternalTaskRegistry();
  const approvals = new ExternalAgentApprovals(rpc, {
    isExternalSession: (id) => tasks.isExternalSession(id),
  });
  const progress = [];
  const factory = createDelegateTools({ rpc, approvals, tasks, waitPollIntervalMs: 2, ...overrides });
  const tools = new Map(factory.tools.map((tool) => [tool.name, tool]));
  function ctx() {
    return {
      signal: new globalThis.AbortController().signal,
      audit: new ExternalAgentAudit(),
      reportProgress: (info) => progress.push(info),
    };
  }
  return { rpc, tasks, approvals, tools, ctx, progress, factory };
}

async function startAndSettleSession(setupResult, args = {}) {
  const { tools, ctx, tasks } = setupResult;
  const started = await tools.get("pi_delegate_start").handler({ cwd: "/repo", task: "Do the thing", ...args }, ctx());
  await flushUntil(() => tasks.get(started.taskId)?.sessionId !== undefined);
  const task = tasks.get(started.taskId);
  return { started, taskId: started.taskId, sessionId: task.sessionId };
}

test("pi_delegate_start returns immediately and queues beyond the cap of 4 (FIFO)", async () => {
  const s = setup();
  const results = [];
  for (let i = 0; i < 5; i += 1) {
    results.push(
      await s.tools.get("pi_delegate_start").handler({ cwd: "/repo", title: `t${i}`, task: `task ${i}` }, s.ctx()),
    );
  }
  await flushUntil(() => s.rpc.calls.filter((c) => c.method === "agent.new").length === 4);
  assert.equal(results[0].status, "running");
  assert.equal(results[4].status, "queued");
  assert.equal(s.tasks.get(results[4].taskId).status, "queued");
  assert.equal(s.tasks.runningCount(), 4);

  // Settling the oldest via its agent_settled event frees a slot for task 5.
  const first = s.tasks.get(results[0].taskId);
  s.rpc.state.lastTextBySession.set(
    first.sessionId,
    handoffText({ status: "done", summary: "ok", evidence: "e", changedFiles: [], verification: "v" }),
  );
  s.rpc.emit({
    kind: "event",
    topic: "agent.events",
    key: first.sessionId,
    data: { type: "agent_settled" },
  });
  await flushUntil(() => s.tasks.get(results[4].taskId)?.sessionId !== undefined);
  assert.equal(s.tasks.get(results[0].taskId).status, "done");
  assert.equal(s.tasks.get(results[4].taskId).status, "running");
});

test("pi_delegate_start builds agent.new payload (worker toolNames, pinned model, worker prompt)", async () => {
  const s = setup();
  const { sessionId } = await startAndSettleSession(s, {
    title: "Fix parser",
    task: "Fix the parser bug in src/parser.ts",
    provider: "anthropic",
    modelId: "claude-sonnet",
    constraints: "No new deps",
    acceptanceCriteria: ["tests pass"],
  });
  const agentNew = s.rpc.calls.find((c) => c.method === "agent.new");
  assert.equal(agentNew.params.cwd, "/repo");
  assert.equal(agentNew.params.provider, "anthropic");
  assert.equal(agentNew.params.modelId, "claude-sonnet");
  assert.equal(agentNew.params.modelSelectionExplicit, true);
  assert.ok(!agentNew.params.toolNames.includes("goal_report"));
  assert.ok(!agentNew.params.toolNames.includes("ai_feedback"));
  assert.ok(!agentNew.params.toolNames.includes("delegate_task"));
  assert.ok(agentNew.params.toolNames.includes("ask_question"));
  assert.ok(agentNew.params.toolNames.includes("bash"));

  const expectedPrompt = buildWorkerInitialPrompt({
    title: "Fix parser",
    task: "Fix the parser bug in src/parser.ts",
    constraints: "No new deps",
    acceptanceCriteria: ["tests pass"],
  });
  assert.ok(
    agentNew.params.message.startsWith(expectedPrompt),
    "initial prompt must come from buildWorkerInitialPrompt",
  );
  assert.match(agentNew.params.message, /Do not ask the user directly outside ask_question/);
  assert.match(agentNew.params.message, /answered:null/);

  const rename = s.rpc.calls.find((c) => c.method === "sessions.rename");
  assert.deepEqual(rename.params, { id: sessionId, name: "[agent] Fix parser" });
  assert.ok(s.tasks.isExternalSession(sessionId));
});

test("pi_delegate_wait settles and parses the handoff (done)", async () => {
  const s = setup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.runningBySession.set(sessionId, false);
  s.rpc.state.lastTextBySession.set(
    sessionId,
    handoffText({
      status: "done",
      summary: "Implemented",
      evidence: "src/parser.ts:42",
      changedFiles: ["src/parser.ts"],
      verification: "npm test passes",
    }),
  );
  const result = await s.tools.get("pi_delegate_wait").handler({ taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(result.status, "done");
  assert.equal(result.running, false);
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.taskId, taskId);
  assert.equal(result.summary, "Implemented");
  assert.deepEqual(result.changedFiles, ["src/parser.ts"]);
  assert.equal(result.verification, "npm test passes");
  assert.equal("handoff" in result, false, "duplicate nested handoff object should be omitted");
  assert.equal(result.lastAssistantText, "Done with the work.", "raw <handoff> block must be stripped");
  assert.equal(s.tasks.get(taskId).status, "done");
  assert.ok(s.progress.length >= 2, "progress reported per poll");
  assert.ok(s.progress.every((p) => p.total === 5000));
});

test("pi_delegate_wait deduplicates handoff-only and prose-fallback outputs", async () => {
  const s = setup();
  const handoffOnly = await startAndSettleSession(s, { title: "Handoff only" });
  s.rpc.state.lastTextBySession.set(
    handoffOnly.sessionId,
    `<handoff>${JSON.stringify({
      status: "done",
      summary: "All good",
      evidence: "a.ts:1",
      changedFiles: [],
      verification: "ok",
    })}</handoff>`,
  );
  const res1 = await s.tools.get("pi_delegate_wait").handler({ taskId: handoffOnly.taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(res1.summary, "All good");
  assert.equal(res1.lastAssistantText, undefined);
  assert.equal("handoff" in res1, false);

  const proseOnly = await startAndSettleSession(s, { title: "Prose only" });
  s.rpc.state.lastTextBySession.set(proseOnly.sessionId, "Plain summary without tags.");
  const res2 = await s.tools.get("pi_delegate_wait").handler({ taskId: proseOnly.taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(res2.summary, "Plain summary without tags.");
  assert.equal(res2.lastAssistantText, undefined);

  const multiTag = await startAndSettleSession(s, { title: "Multi tag" });
  s.rpc.state.lastTextBySession.set(
    multiTag.sessionId,
    `Report body.\n<handoff>{"status":"done","summary":"Done","evidence":"e","changedFiles":[],"verification":"v"}</handoff>\n<handoff>{"status":"done","summary":"Dup"}</handoff>`,
  );
  const res3 = await s.tools.get("pi_delegate_wait").handler({ taskId: multiTag.taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(res3.lastAssistantText, "Report body.");
});

test("pi_delegate_wait omits stale handoff fields while a resumed task is waiting or running", async () => {
  const s = setup();
  const { taskId, sessionId } = await startAndSettleSession(s, { title: "Resume check" });
  s.rpc.state.lastTextBySession.set(
    sessionId,
    handoffText({
      status: "done",
      summary: "Old summary",
      evidence: "old:1",
      changedFiles: ["old.ts"],
      verification: "old ok",
    }),
  );
  const first = await s.tools.get("pi_delegate_wait").handler({ taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(first.summary, "Old summary");

  await s.tools.get("pi_delegate_resume").handler({ taskId, instructions: "Check again", rework: true }, s.ctx());
  s.rpc.state.runningBySession.set(sessionId, true);
  s.rpc.state.lastTextBySession.set(sessionId, "Working on round 2...");
  const runningRes = await s.tools.get("pi_delegate_wait").handler({ taskId, timeoutMs: 25 }, s.ctx());
  assert.equal(runningRes.status, "running");
  assert.equal(runningRes.summary, undefined);
  assert.equal(runningRes.lastAssistantText, "Working on round 2...");

  s.approvals.observe({
    kind: "event",
    topic: "agent.events",
    key: sessionId,
    data: {
      type: "extension_ui_request",
      id: "ask-r2",
      method: "ask",
      questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }],
    },
  });
  const askRes = await s.tools.get("pi_delegate_wait").handler({ taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(askRes.status, "needs_input");
  assert.equal(askRes.pending.requestId, "ask-r2");
  assert.equal(askRes.summary, undefined);
});

test("pi_delegate_wait surfaces needs_input from the handoff, and failed on empty output", async () => {
  const s = setup();
  const first = await startAndSettleSession(s, { title: "Needs decision" });
  s.rpc.state.lastTextBySession.set(
    first.sessionId,
    handoffText({
      status: "needs_input",
      summary: "Blocked on DB choice",
      evidence: "",
      changedFiles: [],
      verification: "",
      question: "Postgres or SQLite?",
    }),
  );
  const needsInput = await s.tools.get("pi_delegate_wait").handler({ taskId: first.taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(needsInput.status, "needs_input");
  assert.equal(needsInput.question, "Postgres or SQLite?");
  assert.equal(needsInput.pending, undefined);

  const second = await startAndSettleSession(s, { title: "Silent failure" });
  s.rpc.state.lastTextBySession.set(second.sessionId, "");
  const failed = await s.tools.get("pi_delegate_wait").handler({ taskId: second.taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(failed.status, "failed");
  assert.equal(parseWorkerHandoff("").status, "failed");
});

test("pi_delegate_wait reports failed when the final assistant message ended in a stream error", async () => {
  const s = setup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.runningBySession.set(sessionId, false);
  // The incident shape: a partial answer cut off mid-word, stopReason "error",
  // no <handoff> block. It used to settle to done with that fragment as summary.
  s.rpc.state.messagesBySession.set(sessionId, [
    { role: "user", content: [{ type: "text", text: "Do the thing" }] },
    {
      role: "assistant",
      content: [{ type: "text", text: "1. src/a.ts:10 — handler ready\n2. src/b.ts:20 → the ab" }],
      stopReason: "error",
      errorMessage: "Upstream response stream ended before completion",
    },
  ]);

  const result = await s.tools.get("pi_delegate_wait").handler({ taskId, timeoutMs: 5000 }, s.ctx());

  assert.equal(result.status, "failed");
  assert.equal(result.running, false);
  assert.match(result.summary, /Upstream response stream ended before completion/);
  assert.match(result.evidence, /→ the ab/);
  assert.equal(s.tasks.get(taskId).status, "failed");
});

test("pi_delegate_wait keeps done when a retried error was followed by a clean final message", async () => {
  const s = setup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.runningBySession.set(sessionId, false);
  s.rpc.state.messagesBySession.set(sessionId, [
    { role: "user", content: [{ type: "text", text: "Do the thing" }] },
    {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "429 Too Many Requests",
    },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: handoffText({
            status: "done",
            summary: "Implemented after retry",
            evidence: "src/parser.ts:42",
            changedFiles: [],
            verification: "ok",
          }),
        },
      ],
      stopReason: "stop",
    },
  ]);

  const result = await s.tools.get("pi_delegate_wait").handler({ taskId, timeoutMs: 5000 }, s.ctx());

  assert.equal(result.status, "done");
  assert.equal(result.summary, "Implemented after retry");
  assert.equal(s.tasks.get(taskId).status, "done");
});

test("agent_settled finalization also fails a truncated delegated turn", async () => {
  const s = setup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.messagesBySession.set(sessionId, [
    { role: "user", content: [{ type: "text", text: "Do the thing" }] },
    {
      role: "assistant",
      content: [{ type: "text", text: "Partial answer → the ab" }],
      stopReason: "error",
      errorMessage: "Upstream response stream ended before completion",
    },
  ]);

  // The event path frees the slot without any waiter polling.
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });
  await flushUntil(() => s.tasks.get(taskId)?.status === "failed");

  const handoff = s.tasks.get(taskId).lastHandoff;
  assert.equal(handoff.status, "failed");
  assert.match(handoff.summary, /Upstream response stream ended before completion/);
  assert.match(handoff.evidence, /→ the ab/);
});

function failedTurnMessages(errorMessage, userContent = [{ type: "text", text: "Do the thing" }]) {
  return [
    { role: "user", content: userContent },
    {
      role: "assistant",
      content: [{ type: "text", text: "Partial work before the stream died" }],
      stopReason: "error",
      errorMessage,
    },
  ];
}

function doneTurnMessages(summary) {
  return [
    { role: "user", content: [{ type: "text", text: "Do the thing" }] },
    {
      role: "assistant",
      content: [
        {
          type: "text",
          text: handoffText({ status: "done", summary, evidence: "src/a.ts:1", changedFiles: [], verification: "ok" }),
        },
      ],
      stopReason: "stop",
    },
  ];
}

function fallbackSetup(overrides = {}) {
  const audits = [];
  const switches = [];
  const s = setup({
    getFallbackConfig: () => ({ enabled: true, model: { provider: "backup", modelId: "b" } }),
    switchSessionModel: async (sessionId, target) => {
      switches.push({ sessionId, target });
      return { ok: true, from: "primary/a", to: "backup/b" };
    },
    recordAudit: (entry) => audits.push(entry),
    ...overrides,
  });
  return { ...s, audits, switches };
}

test("model fallback switches the same session once, keeps running, then attaches fallback to the handoff", async () => {
  const s = fallbackSetup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.modelBySession.set(sessionId, { provider: "primary", id: "a" });
  s.rpc.state.messagesBySession.set(sessionId, failedTurnMessages("429 Too Many Requests"));
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });

  await flushUntil(() => s.switches.length === 1);
  assert.deepEqual(s.switches[0], {
    sessionId,
    target: { provider: "backup", modelId: "b" },
  });
  const runningTask = s.tasks.get(taskId);
  assert.equal(runningTask.status, "running", "fallback must not finalize as failed");
  assert.deepEqual(runningTask.fallback, {
    from: "primary/a",
    to: "backup/b",
    reason: "429 Too Many Requests",
  });
  assert.equal(s.audits.length, 1);
  assert.equal(s.audits[0].kind, "modelFallback");
  assert.equal(s.audits[0].ok, true);
  assert.equal(s.audits[0].fromModel, "primary/a");
  assert.equal(s.audits[0].toModel, "backup/b");
  assert.equal(s.audits[0].error, "429 Too Many Requests");
  assert.equal(s.audits[0].sessionId, sessionId);
  assert.equal(s.audits[0].title, "Do the thing");

  const prompt = s.rpc.calls.filter((c) => c.method === "agent.command" && c.params.command.type === "prompt").at(-1);
  assert.equal(prompt.params.sessionId, sessionId);
  assert.match(prompt.params.command.message, /Automatic model fallback/);
  assert.match(prompt.params.command.message, /Do NOT repeat mutating actions/);
  assert.match(prompt.params.command.message, /Previous model: primary\/a/);
  assert.match(prompt.params.command.message, /<handoff>/);

  // The continuation turn starts, then completes on the fallback model.
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_start" } });
  s.rpc.state.messagesBySession.set(sessionId, doneTurnMessages("Finished on fallback"));
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });
  await flushUntil(() => s.tasks.get(taskId)?.status === "done");

  const done = s.tasks.get(taskId);
  assert.equal(done.lastHandoff.summary, "Finished on fallback");
  assert.deepEqual(done.lastHandoff.fallback, {
    from: "primary/a",
    to: "backup/b",
    reason: "429 Too Many Requests",
  });
  assert.equal(s.switches.length, 1, "only one attempt per task");
});

test("model fallback is skipped for auth, policy, loop-guard, and quota errors", async () => {
  for (const errorMessage of [
    "401 Unauthorized",
    "403 Forbidden: policy denied",
    "Model not found: backup/b",
    "这条回复已停止 (502: you can retry your request)",
    "insufficient_quota: quota exceeded",
  ]) {
    const s = fallbackSetup();
    const { taskId, sessionId } = await startAndSettleSession(s);
    s.rpc.state.modelBySession.set(sessionId, { provider: "primary", id: "a" });
    s.rpc.state.messagesBySession.set(sessionId, failedTurnMessages(errorMessage));
    s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });
    await flushUntil(() => s.tasks.get(taskId)?.status === "failed");
    assert.equal(s.switches.length, 0, errorMessage);
    assert.equal(s.audits.length, 0, errorMessage);
    assert.equal(s.tasks.get(taskId).lastHandoff.fallback, undefined, errorMessage);
  }
});

test("model fallback is skipped when the configured model is the failed one", async () => {
  const s = fallbackSetup({
    getFallbackConfig: () => ({ enabled: true, model: { provider: "primary", modelId: "a" } }),
  });
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.modelBySession.set(sessionId, { provider: "primary", id: "a" });
  s.rpc.state.messagesBySession.set(sessionId, failedTurnMessages("429 Too Many Requests"));
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });
  await flushUntil(() => s.tasks.get(taskId)?.status === "failed");
  assert.equal(s.switches.length, 0);
  assert.equal(s.audits.length, 0);
});

test("model fallback is skipped for image conversations when the target is text-only", async () => {
  const s = fallbackSetup({ modelSupportsImages: () => false });
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.modelBySession.set(sessionId, { provider: "primary", id: "a" });
  s.rpc.state.messagesBySession.set(
    sessionId,
    failedTurnMessages("502 Bad Gateway", [
      { type: "text", text: "see screenshot" },
      { type: "image", source: { type: "url", url: "" } },
    ]),
  );
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });
  await flushUntil(() => s.tasks.get(taskId)?.status === "failed");
  assert.equal(s.switches.length, 0);
  assert.equal(s.tasks.get(taskId).lastHandoff.fallback, undefined);
});

test("a failed switch is audited and leaves the original failed handoff in place", async () => {
  const s = fallbackSetup({
    switchSessionModel: async () => ({ ok: false, reason: "model not found: backup/b" }),
  });
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.modelBySession.set(sessionId, { provider: "primary", id: "a" });
  s.rpc.state.messagesBySession.set(sessionId, failedTurnMessages("Upstream response stream ended before completion"));
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });
  await flushUntil(() => s.tasks.get(taskId)?.status === "failed");
  assert.equal(s.audits.length, 1);
  assert.equal(s.audits[0].ok, false);
  assert.match(s.audits[0].error, /model not found/);
  assert.equal(s.tasks.get(taskId).lastHandoff.fallback, undefined);
  assert.match(s.tasks.get(taskId).lastHandoff.summary, /Upstream response stream ended/);
});

test("a continuation-prompt failure is audited and finalizes the task as failed without fallback metadata", async () => {
  const s = fallbackSetup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.commandError = "agent.command rejected the prompt";
  s.rpc.state.modelBySession.set(sessionId, { provider: "primary", id: "a" });
  s.rpc.state.messagesBySession.set(sessionId, failedTurnMessages("429 Too Many Requests"));
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });
  await flushUntil(() => s.tasks.get(taskId)?.status === "failed");

  assert.equal(s.switches.length, 1);
  assert.equal(s.tasks.get(taskId).fallback, undefined);
  assert.equal(s.tasks.get(taskId).lastHandoff.fallback, undefined);
  assert.equal(s.audits.length, 1);
  assert.equal(s.audits[0].ok, false);
  assert.match(s.audits[0].error, /agent.command rejected the prompt/);
});

test("a task falls back at most once even when the continuation also fails", async () => {
  const s = fallbackSetup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.modelBySession.set(sessionId, { provider: "primary", id: "a" });
  s.rpc.state.messagesBySession.set(sessionId, failedTurnMessages("429 Too Many Requests"));
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });
  await flushUntil(() => s.switches.length === 1 && s.tasks.get(taskId).status === "running");

  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_start" } });
  s.rpc.state.messagesBySession.set(sessionId, failedTurnMessages("502 Bad Gateway"));
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });
  await flushUntil(() => s.tasks.get(taskId)?.status === "failed");

  assert.equal(s.switches.length, 1, "max one fallback per task");
  assert.equal(s.audits.length, 1);
  assert.deepEqual(s.tasks.get(taskId).lastHandoff.fallback, {
    from: "primary/a",
    to: "backup/b",
    reason: "429 Too Many Requests",
  });
});

test("a concurrent wait poll never finalizes as failed while the fallback switch is in flight", async () => {
  let resolveSwitch;
  const pendingSwitches = [];
  const s = fallbackSetup({
    switchSessionModel: (sessionId, target) => {
      pendingSwitches.push({ sessionId, target });
      return new Promise((resolve) => {
        resolveSwitch = resolve;
      });
    },
  });
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.modelBySession.set(sessionId, { provider: "primary", id: "a" });
  s.rpc.state.messagesBySession.set(sessionId, failedTurnMessages("429 Too Many Requests"));
  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_settled" } });
  await flushUntil(() => pendingSwitches.length === 1);

  const waitPromise = s.tools.get("pi_delegate_wait").handler({ taskId, timeoutMs: 5000 }, s.ctx());
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(s.tasks.get(taskId).status, "running", "wait must await the in-flight finalization");

  resolveSwitch({ ok: true, from: "primary/a", to: "backup/b" });
  await flushUntil(() =>
    s.rpc.calls.some((call) => call.method === "agent.command" && call.params.command.type === "prompt"),
  );
  assert.equal(s.tasks.get(taskId).status, "running");

  s.rpc.emit({ kind: "event", topic: "agent.events", key: sessionId, data: { type: "agent_start" } });
  s.rpc.state.messagesBySession.set(sessionId, doneTurnMessages("Finished after the concurrent wait"));
  const result = await waitPromise;
  assert.equal(result.status, "done");
  assert.equal(result.summary, "Finished after the concurrent wait");
  assert.deepEqual(result.fallback, { from: "primary/a", to: "backup/b", reason: "429 Too Many Requests" });
});

test("pi_delegate_wait returns needs_input with the pending ask (waiting_user)", async () => {
  const s = setup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.runningBySession.set(sessionId, true);
  s.approvals.observe({
    kind: "event",
    topic: "agent.events",
    key: sessionId,
    data: {
      type: "extension_ui_request",
      id: "ask-1",
      method: "ask",
      questions: [{ question: "Which DB?", options: [{ label: "Postgres" }] }],
    },
  });
  const result = await s.tools.get("pi_delegate_wait").handler({ taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(result.status, "needs_input");
  assert.equal(result.running, true);
  assert.equal(result.pending.method, "ask");
  assert.equal(result.pending.requestId, "ask-1");
  assert.equal(s.tasks.get(taskId).status, "waiting_user");
});

test("pi_delegate_wait times out with running=true; aborted signal returns current status", async () => {
  const s = setup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.runningBySession.set(sessionId, true);
  const timedOut = await s.tools.get("pi_delegate_wait").handler({ taskId, timeoutMs: 25 }, s.ctx());
  assert.equal(timedOut.status, "running");
  assert.equal(timedOut.running, true);
  assert.ok(timedOut.elapsedMs >= 20);

  const controller = new globalThis.AbortController();
  controller.abort();
  const aborted = await s.tools
    .get("pi_delegate_wait")
    .handler(
      { taskId, timeoutMs: 5000 },
      { signal: controller.signal, audit: new ExternalAgentAudit(), reportProgress: () => {} },
    );
  assert.equal(aborted.status, "running");
});

test("pi_delegate_resume with answer builds a follow-up prompt and reruns", async () => {
  const s = setup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.lastTextBySession.set(
    sessionId,
    handoffText({
      status: "needs_input",
      summary: "?",
      evidence: "",
      changedFiles: [],
      verification: "",
      question: "Which DB?",
    }),
  );
  await s.tools.get("pi_delegate_wait").handler({ taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(s.tasks.get(taskId).status, "needs_input");

  const resumed = await s.tools.get("pi_delegate_resume").handler({ taskId, answer: "Use Postgres" }, s.ctx());
  assert.equal(resumed.status, "running");
  assert.equal(resumed.rounds, 0);
  const promptCall = s.rpc.calls.filter((c) => c.method === "agent.command").at(-1);
  assert.equal(promptCall.params.sessionId, sessionId);
  assert.equal(promptCall.params.command.type, "prompt");
  assert.match(promptCall.params.command.message, /Continuing with clarification/);
  assert.match(promptCall.params.command.message, /Use Postgres/);
  assert.match(promptCall.params.command.message, /<handoff>/);
});

test("rework rounds increment without a hard cap", async () => {
  const s = setup();
  const { taskId } = await startAndSettleSession(s);
  s.tasks.update(taskId, { status: "done" });

  const first = await s.tools
    .get("pi_delegate_resume")
    .handler({ taskId, instructions: "Fix A", rework: true }, s.ctx());
  assert.equal(first.rounds, 1);
  s.tasks.update(taskId, { status: "done" });

  const second = await s.tools
    .get("pi_delegate_resume")
    .handler({ taskId, instructions: "Fix B", rework: true }, s.ctx());
  assert.equal(second.rounds, 2);
  const reworkPrompt = s.rpc.calls.filter((c) => c.method === "agent.command").at(-1).params.command.message;
  assert.match(reworkPrompt, /rework request from Lead AI/);
  assert.match(reworkPrompt, /Fix B/);
  s.tasks.update(taskId, { status: "done" });

  const third = await s.tools
    .get("pi_delegate_resume")
    .handler({ taskId, instructions: "Fix C", rework: true }, s.ctx());
  assert.equal(third.rounds, 3);
  assert.equal(third.status, "running");
});

test("abort marks interrupted; plain instructions resume without counting a round", async () => {
  const s = setup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.rpc.state.runningBySession.set(sessionId, true);
  const aborted = await s.tools.get("pi_delegate_abort").handler({ taskId }, s.ctx());
  assert.equal(aborted.status, "interrupted");
  const abortCall = s.rpc.calls.filter((c) => c.method === "agent.command").at(-1);
  assert.deepEqual(abortCall.params, { sessionId, command: { type: "abort" } });
  assert.equal(s.tasks.get(taskId).status, "interrupted");

  const resumed = await s.tools
    .get("pi_delegate_resume")
    .handler({ taskId, instructions: "Continue the work" }, s.ctx());
  assert.equal(resumed.status, "running");
  assert.equal(resumed.rounds, 0);
  const prompt = s.rpc.calls.filter((c) => c.method === "agent.command").at(-1).params.command.message;
  assert.match(prompt, /Resuming an interrupted run/);
  assert.match(prompt, /Continue the work/);
});

test("pi_wait works on a raw external session (no toolNames pinned)", async () => {
  const s = setup();
  const created = await s.tools
    .get("pi_session_create")
    .handler({ cwd: "/repo", mode: "raw", title: "Raw session" }, s.ctx());
  assert.equal(created.mode, "raw");
  assert.ok(created.sessionId);
  const agentNew = s.rpc.calls.find((c) => c.method === "agent.new");
  assert.ok(!("toolNames" in agentNew.params), "raw mode must omit toolNames");
  assert.ok(s.tasks.isExternalSession(created.sessionId));

  s.rpc.state.runningBySession.set(created.sessionId, true);
  const timedOut = await s.tools.get("pi_wait").handler({ sessionId: created.sessionId, timeoutMs: 20 }, s.ctx());
  assert.equal(timedOut.running, true);

  s.rpc.state.runningBySession.set(created.sessionId, false);
  s.rpc.state.lastTextBySession.set(created.sessionId, "raw session finished quietly");
  const settled = await s.tools.get("pi_wait").handler({ sessionId: created.sessionId, timeoutMs: 5000 }, s.ctx());
  assert.equal(settled.status, "done");
  assert.equal(settled.running, false);
  assert.match(settled.lastAssistantText, /raw session finished quietly/);
});

test("pi_session_create defaults to worker mode and registers the session", async () => {
  const s = setup();
  const created = await s.tools.get("pi_session_create").handler({ cwd: "/repo" }, s.ctx());
  assert.equal(created.mode, "worker");
  const agentNew = s.rpc.calls.find((c) => c.method === "agent.new");
  assert.ok(agentNew.params.toolNames.includes("ask_question"));
  assert.ok(!agentNew.params.toolNames.includes("delegate_task"));
  assert.ok(s.tasks.isExternalSession(created.sessionId));
});

test("unknown profile and running-task resume are rejected; list reports queue state", async () => {
  const s = setup();
  await assert.rejects(
    s.tools.get("pi_delegate_start").handler({ cwd: "/repo", task: "x", profile: "nope" }, s.ctx()),
    /unknown profile/,
  );
  const { taskId } = await startAndSettleSession(s);
  await assert.rejects(
    s.tools.get("pi_delegate_resume").handler({ taskId, answer: "too early" }, s.ctx()),
    /still running/,
  );
  const listed = await s.tools.get("pi_delegate_list").handler({}, s.ctx());
  assert.equal(listed.maxConcurrent, 4);
  assert.equal(listed.running, 1);
  assert.equal(listed.tasks.length, 1);
  const filtered = await s.tools.get("pi_delegate_list").handler({ status: "done" }, s.ctx());
  assert.equal(filtered.tasks.length, 0);
});

test("queued task survives a tools-factory restart and handlers do not duplicate", async () => {
  const s = setup();
  const results = [];
  for (let i = 0; i < 5; i += 1) {
    results.push(
      await s.tools.get("pi_delegate_start").handler({ cwd: "/repo", title: `t${i}`, task: `task body ${i}` }, s.ctx()),
    );
  }
  await flushUntil(() => s.rpc.calls.filter((c) => c.method === "agent.new").length === 4);
  assert.equal(s.tasks.get(results[4].taskId).status, "queued");
  assert.equal(s.rpc.handlerCount(), 1);

  // Simulated restart: dispose factory 1, build factory 2 over the same registry.
  s.factory.dispose();
  assert.equal(s.rpc.handlerCount(), 0, "previous event handler unsubscribed");
  const factory2 = createDelegateTools({ rpc: s.rpc, approvals: s.approvals, tasks: s.tasks, waitPollIntervalMs: 2 });
  assert.equal(s.rpc.handlerCount(), 1, "exactly one handler after restart");

  // Free a slot via the new factory's event handler; the queued 5th task
  // must start with its original context (task text) intact.
  const first = s.tasks.get(results[0].taskId);
  s.rpc.state.lastTextBySession.set(
    first.sessionId,
    handoffText({ status: "done", summary: "ok", evidence: "e", changedFiles: [], verification: "v" }),
  );
  s.rpc.emit({ kind: "event", topic: "agent.events", key: first.sessionId, data: { type: "agent_settled" } });
  await flushUntil(() => s.tasks.get(results[4].taskId)?.sessionId !== undefined);
  assert.equal(s.tasks.get(results[4].taskId).status, "running");
  const fifthNew = s.rpc.calls.filter((c) => c.method === "agent.new").at(-1);
  assert.match(fifthNew.params.message, /task body 4/);
  factory2.dispose();
  assert.equal(s.rpc.handlerCount(), 0);
});

async function startWaitingUser(s) {
  const started = await startAndSettleSession(s);
  s.rpc.state.runningBySession.set(started.sessionId, true);
  s.approvals.observe({
    kind: "event",
    topic: "agent.events",
    key: started.sessionId,
    data: {
      type: "extension_ui_request",
      id: "ask-9",
      method: "ask",
      questions: [{ question: "Which DB?", options: [{ label: "Postgres" }, { label: "SQLite" }] }],
    },
  });
  const waited = await s.tools.get("pi_delegate_wait").handler({ taskId: started.taskId, timeoutMs: 5000 }, s.ctx());
  assert.equal(waited.status, "needs_input");
  assert.equal(s.tasks.get(started.taskId).status, "waiting_user");
  return started;
}

test("pi_delegate_resume from waiting_user with a string answer resolves the pending ask", async () => {
  const s = setup();
  const { taskId, sessionId } = await startWaitingUser(s);
  const resumed = await s.tools.get("pi_delegate_resume").handler({ taskId, answer: "Postgres please" }, s.ctx());
  assert.deepEqual(resumed, { taskId, sessionId, status: "running", responded: "ask-9" });
  assert.equal(s.tasks.get(taskId).status, "running");
  const respondCall = s.rpc.calls.filter((c) => c.method === "agent.command").at(-1);
  assert.equal(respondCall.params.sessionId, sessionId);
  assert.equal(respondCall.params.command.type, "extension_ui_response");
  assert.equal(respondCall.params.command.id, "ask-9");
  assert.deepEqual(respondCall.params.command.answers, [{ question: "Which DB?", other: "Postgres please" }]);
  // No handoff prompt was sent for the ask path.
  assert.ok(!s.rpc.calls.some((c) => c.method === "agent.command" && c.params.command.type === "prompt"));
});

test("pi_delegate_resume from waiting_user with an answers array passes it through", async () => {
  const s = setup();
  const { taskId } = await startWaitingUser(s);
  const answers = [{ question: "Which DB?", selected: ["SQLite"] }];
  const resumed = await s.tools.get("pi_delegate_resume").handler({ taskId, answer: answers }, s.ctx());
  assert.equal(resumed.status, "running");
  assert.equal(resumed.responded, "ask-9");
  const respondCall = s.rpc.calls.filter((c) => c.method === "agent.command").at(-1);
  assert.deepEqual(respondCall.params.command.answers, answers);
});

test("pi_delegate_resume from waiting_user without a pending ask falls back to the handoff path", async () => {
  const s = setup();
  const { taskId, sessionId } = await startAndSettleSession(s);
  s.tasks.update(taskId, { status: "waiting_user" });
  const resumed = await s.tools.get("pi_delegate_resume").handler({ taskId, answer: "decide it yourself" }, s.ctx());
  assert.equal(resumed.status, "running");
  const promptCall = s.rpc.calls.filter((c) => c.method === "agent.command").at(-1);
  assert.equal(promptCall.params.sessionId, sessionId);
  assert.equal(promptCall.params.command.type, "prompt");
  assert.match(promptCall.params.command.message, /decide it yourself/);
});
