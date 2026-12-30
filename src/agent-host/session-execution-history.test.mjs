import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Type } from "typebox";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  SessionManager,
  SettingsManager,
  createAgentSessionServices,
  createAgentSessionFromServices,
} from "@earendil-works/pi-coding-agent";

const { SessionExecutionHistory, setAgentSessionSource } = await importTestBundle("session-execution-history", {
  packages: "external",
  stdin: {
    contents:
      'export {SessionExecutionHistory} from "./session-execution-history.ts"; export {setAgentSessionSource} from "./session-source.ts";',
    resolveDir: import.meta.dirname,
    loader: "ts",
  },
});
function assistant(model, content, stopReason) {
  const stream = createAssistantMessageEventStream(),
    message = {
      role: "assistant",
      content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      stopReason,
      timestamp: Date.now(),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
  void Promise.resolve().then(() => {
    stream.push({ type: "done", reason: stopReason, message });
    stream.end();
  });
  return stream;
}
async function fixture(
  t,
  failParent = false,
  invalidJournal = false,
  input = { text: "PRIVATE_ORIGINAL" },
  childCount = 1,
  storeSync = true,
) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-durable-tools-")),
    manager = SessionManager.create(dir, path.join(dir, "sessions"));
  setAgentSessionSource(manager, "local");
  const history = new SessionExecutionHistory(manager, path.join(dir, "desktop"), { sync: storeSync });
  await history.recover();
  if (invalidJournal)
    mkdirSync(path.join(dir, "desktop/tool-executions", manager.getSessionId() + ".jsonl"), { recursive: true });
  const services = await createAgentSessionServices({
    cwd: dir,
    agentDir: dir,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
    resourceLoaderOptions: {
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      extensionFactories: [history.extension()],
    },
  });
  await services.modelRuntime.setRuntimeApiKey("anthropic", "offline-execution-history-fixture");
  let childExecutions = 0;
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    model: services.modelRuntime.getModel("anthropic", "claude-sonnet-5-5"),
    customTools: [
      history.tool(),
      {
        name: "child",
        label: "Child",
        description: "Child fixture",
        parameters: Type.Object({ text: Type.String() }),
        exposure: "deferred",
        async execute(_id, params, _signal, _update, ctx) {
          childExecutions++;
          if (childCount > 1) await ctx.executeTool("leaf", params);
          return {
            content: [{ type: "text", text: "ORIGINAL_CHILD_RESULT_" + params.text }],
            structuredContent: { output: "STRUCTURED_ORIGINAL_" + params.text },
            details: { processId: "fixture-process", runId: "fixture-run" },
          };
        },
      },
      {
        name: "leaf",
        label: "Leaf",
        description: "Third-level fixture",
        parameters: Type.Object({ text: Type.String() }),
        exposure: "deferred",
        async execute(_id, params) {
          return { content: [{ type: "text", text: "ORIGINAL_LEAF_" + params.text }] };
        },
      },
      {
        name: "caller",
        label: "Caller",
        description: "Parent fixture",
        parameters: Type.Object({ text: Type.String() }),
        async execute(_id, params, _signal, _update, ctx) {
          const children = await Promise.all(
            Array.from({ length: childCount }, () => ctx.executeTool("child", params)),
          );
          const child = children[0];
          if (failParent) throw new Error("parent failed after child completed");
          return child.result;
        },
      },
    ],
  });
  let calls = 0;
  const requests = [];
  session.agent.streamFunction = (model, context) => {
    requests.push(context);
    return ++calls === 1
      ? assistant(model, [{ type: "toolCall", id: "parent-call", name: "caller", arguments: input }], "toolUse")
      : assistant(model, [{ type: "text", text: "done" }], "stop");
  };
  await session.bindExtensions({ mode: "rpc" });
  t.after(async () => {
    session.dispose();
    await history.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    session,
    manager,
    history,
    requests,
    get executed() {
      return childExecutions;
    },
  };
}

function historyFixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-history-context-")),
    manager = SessionManager.create(dir, path.join(dir, "sessions"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  setAgentSessionSource(manager, "local");
  manager.appendMessage({ role: "user", content: "History fixture", timestamp: Date.now() });
  const history = new SessionExecutionHistory(manager, path.join(dir, "desktop")),
    handlers = new Map();
  history.extension().factory({ on: (event, handler) => handlers.set(event, handler) });
  return { dir, manager, history, handlers };
}

function appendExecution(history, manager, executionId, status, extra = {}) {
  return history.store.append({
    executionId,
    runId: "run",
    toolCallId: executionId,
    rootToolCallId: executionId,
    anchorEntryId: manager.getLeafId(),
    source: "local",
    toolName: "fixture",
    status,
    requestedAt: 1,
    ...extra,
  });
}

async function contextMessage(handlers) {
  const result = await handlers.get("context")({ type: "context", messages: [] });
  return result?.messages?.at(-1);
}

/** Put a model-issued history lookup on the branch, as older builds prompted on every request. */
function appendLookup(manager, executionId = "normal") {
  manager.appendMessage({
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "old-lookup",
        name: "tool_history_get",
        arguments: { executionId, includeContent: true },
      },
    ],
    stopReason: "toolUse",
    timestamp: Date.now(),
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "old-lookup",
    toolName: "tool_history_get",
    content: [{ type: "text", text: '{"records":[]}' }],
    isError: false,
    timestamp: Date.now(),
  });
}

test("context stays silent for clean sessions and tells lookup-heavy sessions to stop", async (t) => {
  const { manager, history, handlers } = historyFixture(t);
  await appendExecution(history, manager, "normal", "succeeded");
  assert.equal(await contextMessage(handlers), undefined, "a clean session gets no history note");

  appendLookup(manager);
  const message = await contextMessage(handlers);
  assert.match(message.content, /No unresolved tool executions/);
  assert.match(message.content, /Do not call tool_history_get/);
  assert.doesNotMatch(message.content, /Unresolved tool execution states/);

  await appendExecution(history, manager, "pending", "interrupted", { outcomeUnknown: true });
  const withPending = await contextMessage(handlers);
  assert.match(withPending.content, /Unresolved tool execution states/);
  assert.doesNotMatch(withPending.content, /No unresolved tool executions/);
});

test("a consumed unresolved execution is never reported as fully settled", async (t) => {
  const { manager, history, handlers } = historyFixture(t);
  appendLookup(manager);
  await appendExecution(history, manager, "pending", "interrupted", { outcomeUnknown: true });
  await history.tool().execute("lookup", { executionId: "pending", includeContent: true });
  const message = await contextMessage(handlers);
  assert.doesNotMatch(message?.content ?? "", /every recorded tool call on this branch has a terminal state/);
});

test("context only prompts for unresolved executions and suppresses consumed lookups across turns", async (t) => {
  const { manager, history, handlers } = historyFixture(t);
  await appendExecution(history, manager, "normal", "succeeded");
  assert.equal(await contextMessage(handlers), undefined);

  await appendExecution(history, manager, "unresolved", "interrupted", { outcomeUnknown: true });
  for (let index = 0; index < 8; index++) await appendExecution(history, manager, `newer-${index}`, "succeeded");
  let message = await contextMessage(handlers);
  assert.match(message.content, /unresolved/);
  assert.match(message.content, /at most once/);

  await history.tool().execute("lookup", { executionId: "unresolved", includeContent: true });
  assert.equal(await contextMessage(handlers), undefined);
  await handlers.get("turn_start")({ type: "turn_start", turnIndex: 1, timestamp: Date.now() });
  assert.equal(await contextMessage(handlers), undefined);
  assert.equal(await contextMessage(handlers), undefined);

  for (const event of ["session_compact", "session_tree", "session_start"]) {
    await handlers.get(event)({ type: event });
    message = await contextMessage(handlers);
    assert.match(message.content, /unresolved/);
  }
});

test("lookup by executionId suppresses repeated unresolved notices without includeContent", async (t) => {
  const { manager, history, handlers } = historyFixture(t);
  await appendExecution(history, manager, "unresolved", "cancelled", { outcomeUnknown: true });
  assert.match((await contextMessage(handlers)).content, /Unresolved tool execution states/);

  // Broad listing without executionId or includeContent should not mark the record as read.
  await history.tool().execute("list", { limit: 10 });
  assert.match((await contextMessage(handlers)).content, /Unresolved tool execution states/);

  // Direct lookup by executionId marks the returned record as read even without includeContent.
  await history.tool().execute("lookup", { executionId: "unresolved" });
  assert.equal(await contextMessage(handlers), undefined);
  await handlers.get("turn_start")({ type: "turn_start", turnIndex: 1, timestamp: Date.now() });
  assert.equal(await contextMessage(handlers), undefined);
});

test("history queries normalize empty filters and content fields return inline values", async (t) => {
  const { manager, history } = historyFixture(t),
    tool = history.tool();
  await appendExecution(history, manager, "inline", "succeeded", {
    result: await history.store.payload({ output: "INLINE_RESULT" }),
  });
  assert.equal(tool.parameters.properties.beforeSequence.minimum, 0);
  assert.deepEqual(
    (await history.query({ parentToolCallId: "", beforeSequence: 0 })).records.map((record) => record.executionId),
    (await history.query({})).records.map((record) => record.executionId),
  );
  await assert.rejects(history.query({ executionId: "" }), /Invalid execution query executionId/);
  await assert.rejects(history.query({ beforeSequence: -1 }), /Invalid execution query beforeSequence/);

  const inline = JSON.parse(
    (
      await tool.execute("lookup", {
        executionId: "inline",
        contentField: "result",
        includeContent: false,
      })
    ).content[0].text,
  );
  assert.deepEqual(inline, { executionId: "inline", field: "result", value: { output: "INLINE_RESULT" } });
  await assert.rejects(tool.execute("lookup", { contentField: "result" }), /execution ID is required/);
  await assert.rejects(
    tool.execute("lookup", { executionId: "missing", contentField: "result" }),
    /Execution not found/,
  );
  await assert.rejects(
    tool.execute("lookup", { executionId: "inline", contentField: "output" }),
    /has no output content/,
  );
});

test("context warns about incomplete history without requesting pointless lookups", async (t) => {
  const { dir, manager, handlers } = historyFixture(t),
    filename = path.join(dir, "desktop/tool-executions", manager.getSessionId() + ".jsonl");
  mkdirSync(path.dirname(filename), { recursive: true });
  appendFileSync(filename, '{"unfinished":');
  const message = await contextMessage(handlers);
  assert.match(message.content, /History complete: false/);
  assert.doesNotMatch(message.content, /Use tool_history_get/);
});

test("context reports persistence failures without inventing execution IDs to look up", async (t) => {
  const { history, handlers } = historyFixture(t),
    append = history.store.append;
  history.store.append = async () => {
    throw new Error("disk full");
  };
  await handlers.get("tool_execution_start")({ toolCallId: "failed-write", toolName: "fixture", args: {} });
  history.store.append = append;
  await handlers.get("turn_start")({ type: "turn_start", turnIndex: 1, timestamp: Date.now() });
  const message = await contextMessage(handlers);
  assert.match(message.content, /Persistence failures/);
  assert.doesNotMatch(message.content, /Use tool_history_get/);
  assert.equal(await contextMessage(handlers), undefined);
});

test("SDK nested results and original canonical history survive reopening without an in-memory restore layer", async (t) => {
  const f = await fixture(t);
  const completions = [];
  f.session.subscribe((event) => {
    if (event.type === "tool_execution_end") completions.push(event);
  });
  await f.session.prompt("Use the fixture", { source: "rpc" });
  assert.equal(f.executed, 1);
  assert.match(readFileSync(f.manager.getSessionFile(), "utf8"), /PRIVATE_ORIGINAL/);
  assert.match(JSON.stringify(f.requests[1].messages), /ORIGINAL_CHILD_RESULT_PRIVATE_ORIGINAL/);
  const history = new SessionExecutionHistory(f.manager, path.join(f.dir, "desktop"));
  const page = await history.query({ includeContent: true });
  const child = page.records.find((record) => record.toolName === "child"),
    parent = page.records.find((record) => record.toolName === "caller");
  assert.equal(child.parentToolCallId, "parent-call");
  assert.equal(child.rootToolCallId, "parent-call");
  assert.equal(child.status, "succeeded");
  assert.equal(parent.status, "succeeded");
  for (const record of [child, parent]) {
    const completed = completions.find((event) => event.toolCallId === record.toolCallId);
    assert.ok(Number.isFinite(completed.durationMs));
    assert.equal(
      record.durationMs,
      completed.durationMs,
      "SDK and reopened Desktop history use the same execution duration",
    );
  }
  assert.equal(child.arguments.value.text, "PRIVATE_ORIGINAL");
  assert.equal(child.result.value.structuredContent.output, "STRUCTURED_ORIGINAL_PRIVATE_ORIGINAL");
  assert.equal(child.resourceRefs.processId, "fixture-process");
  const tool = history.tool();
  const result = await tool.execute("lookup", { executionId: child.executionId, includeContent: true });
  assert.match(result.content[0].text, /STRUCTURED_ORIGINAL_PRIVATE_ORIGINAL/);
  assert.equal(f.executed, 1, "Reading history must not execute the old operation again");
  const event = { type: "tool_execution_end", toolCallId: child.toolCallId, result: child.result.value };
  const projected = history.projectEvent(event);
  assert.equal(projected.result.structuredContent, undefined);
  assert.ok(event.result.structuredContent);
});

test("live todo plan details stay complete while other large details remain bounded", (t) => {
  const { history } = historyFixture(t);
  const todos = Array.from({ length: 20 }, (_, index) => ({
    content: `Step ${index} ${"x".repeat(500)}`,
    status: "pending",
  }));
  const todoEvent = {
    type: "tool_execution_end",
    toolCallId: "todo-call",
    toolName: "todo_write",
    result: { content: [], details: { todos } },
  };
  assert.deepEqual(history.projectEvent(todoEvent).result.details, { todos });

  const otherEvent = {
    type: "tool_execution_end",
    toolCallId: "other-call",
    toolName: "read",
    result: { content: [], details: { blob: "x".repeat(5000) } },
  };
  assert.equal(history.projectEvent(otherEvent).result.details.contentOmitted, true);
});

test("live delegation report details stay complete even when the brief exceeds the display bound", (t) => {
  const { history } = historyFixture(t);
  const report = {
    workerId: "worker-02",
    title: "Implement E2E scenario index",
    model: "loc-mode/opencode-go/muse-ember-1.1",
    status: "running",
    turn: 1,
    maxReworkRounds: 2,
    summary: "",
    changedFiles: [],
    verification: "",
    tokens: 1234,
    elapsedMs: 4200,
    // The brief carries the full delegated task text, easily past the 4096-char bound.
    brief: "task ".repeat(1500),
    steps: [{ tool: "bash", text: "npm run test:changed", state: "run", turn: 1 }],
  };
  assert.ok(JSON.stringify(report).length > 4096);
  const projected = history.projectEvent({
    type: "tool_execution_update",
    toolCallId: "delegate_task_5",
    toolName: "delegate_task",
    partialResult: { content: [{ type: "text", text: "Worker running…" }], details: report },
  });
  assert.deepEqual(projected.partialResult.details, report);
});

test("a parent failure preserves the independently successful nested execution", async (t) => {
  const f = await fixture(t, true);
  await f.session.prompt("Use the fixture", { source: "rpc" });
  const page = await f.history.query();
  assert.equal(page.records.find((record) => record.toolName === "child").status, "succeeded");
  assert.equal(page.records.find((record) => record.toolName === "caller").status, "failed");
});

test("an execution journal write failure blocks effects at the awaited tool_call hook", async (t) => {
  const f = await fixture(t, false, true);
  await f.session.prompt("Use the fixture", { source: "rpc" });
  assert.equal(f.executed, 0);
  const result = f.manager
    .getEntries()
    .find((entry) => entry.type === "message" && entry.message.role === "toolResult");
  assert.equal(result.message.isError, true);
  assert.match(JSON.stringify(result), /EXECUTION_HISTORY_UNAVAILABLE/);
});

test("a reopened and compacted SDK session discovers original child results through the model history tool", async (t) => {
  const f = await fixture(t);
  await f.session.prompt("Complete the fixture", { source: "rpc" });
  const child = (await f.history.query()).records.find((record) => record.toolName === "child");
  const last = f.manager.getBranch().at(-1);
  f.manager.appendCompaction(`Child completed; execution ${child.executionId}`, last.id, 100);
  f.session.dispose();
  const manager = SessionManager.open(f.manager.getSessionFile());
  setAgentSessionSource(manager, "local");
  const history = new SessionExecutionHistory(manager, path.join(f.dir, "desktop"));
  await history.recover();
  const services = await createAgentSessionServices({
    cwd: f.dir,
    agentDir: f.dir,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
    resourceLoaderOptions: {
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      extensionFactories: [history.extension()],
    },
  });
  await services.modelRuntime.setRuntimeApiKey("anthropic", "offline-reopen-fixture");
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    model: services.modelRuntime.getModel("anthropic", "claude-sonnet-5-5"),
    customTools: [history.tool()],
  });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "rpc" });
  const requests = [];
  session.agent.streamFunction = (model, context) => {
    requests.push(context);
    return requests.length === 1
      ? assistant(
          model,
          [
            {
              type: "toolCall",
              id: "read-history",
              name: "tool_history_get",
              arguments: { executionId: child.executionId, includeContent: true },
            },
          ],
          "toolUse",
        )
      : assistant(model, [{ type: "text", text: "Recovered original result" }], "stop");
  };
  await session.prompt("Recover the previous output without executing it again", { source: "rpc" });
  assert.ok(session.getActiveToolNames().includes("tool_history_get"));
  assert.match(JSON.stringify(requests[1].messages), /STRUCTURED_ORIGINAL_PRIVATE_ORIGINAL/);
  assert.equal(f.executed, 1);
  const lookup = JSON.parse((await history.tool().execute("summary", {})).content[0].text);
  assert.equal(
    lookup.records.some((record) => record.toolName === "tool_history_get"),
    false,
  );
  await assert.rejects(history.query({ limit: NaN }), /Invalid execution query/);
});

test("three-level concurrent tools retain original payloads beyond upstream nested-summary limits", async (t) => {
  const marker = "RAW_BEYOND_SUMMARY_" + "x".repeat(12 * 1024);
  // 130 children = 260 nested calls (upstream cap 256) with 12 KiB args (upstream per-call cap
  // 8 KiB), so the scale is the point. Only the per-append fsync/open-close churn is relaxed via
  // the store seam; every journal/content write and assertion below stays on the real disk path.
  const f = await fixture(t, false, false, { text: marker }, 130, false);
  await f.session.prompt("Run the concurrent fixture", { source: "rpc" });
  assert.equal(f.executed, 130);
  const first = await f.history.query({ limit: 200 });
  const second = await f.history.query({ limit: 200, beforeSequence: first.nextBeforeSequence });
  const records = [...first.records, ...second.records];
  assert.equal(records.length, 261);
  const leaf = records.find((record) => record.toolName === "leaf");
  const parent = records.find((record) => record.toolCallId === leaf.parentToolCallId);
  assert.equal(parent.toolName, "child");
  assert.equal(leaf.rootToolCallId, "parent-call");
  const original = (await f.history.query({ executionId: leaf.executionId, includeContent: true })).records[0];
  assert.equal(original.arguments.value.text, marker);
  assert.equal(original.result.value.content[0].text, "ORIGINAL_LEAF_" + marker);
  const chunk = JSON.parse(
    (
      await f.history.tool().execute("chunk", {
        executionId: leaf.executionId,
        contentField: "result",
        contentOffset: 0,
        maxContentBytes: 1024,
      })
    ).content[0].text,
  );
  assert.equal(chunk.executionId, leaf.executionId);
  assert.equal(chunk.field, "result");
  assert.equal(chunk.chunk.offset, 0);
  assert.match(chunk.chunk.text, /ORIGINAL_LEAF_/);
  assert.ok(chunk.chunk.nextOffset);
});

test("invalid input is preserved as a failed attempt without executing the target", async (t) => {
  const f = await fixture(t, false, false, { extra: "ORIGINAL_INVALID_INPUT" });
  await f.session.prompt("Invalid fixture input", { source: "rpc" });
  assert.equal(f.executed, 0);
  const attempt = (await f.history.query({ includeContent: true })).records[0];
  assert.equal(attempt.status, "failed");
  assert.equal(attempt.arguments.value.extra, "ORIGINAL_INVALID_INPUT");
});

test("execution RPC branch selection excludes original results from a sibling branch", async (t) => {
  const f = await fixture(t);
  await f.session.prompt("Original branch", { source: "rpc" });
  const originalLeaf = f.manager.getLeafId(),
    original = f.manager.getBranch();
  f.manager.branch(original.find((entry) => entry.type === "message" && entry.message.role === "user").id);
  f.manager.appendMessage({
    ...original.find((entry) => entry.type === "message" && entry.message.role === "assistant").message,
    content: [{ type: "text", text: "Sibling branch" }],
    stopReason: "stop",
  });
  await f.history.requested({
    toolCallId: "sibling-call",
    toolName: "sibling",
    args: { text: "SIBLING_RAW_ARGUMENT" },
  });
  await f.history.running({ toolCallId: "sibling-call", toolName: "sibling" });
  await f.history.ended({
    toolCallId: "sibling-call",
    toolName: "sibling",
    result: { content: [{ type: "text", text: "SIBLING_RAW_RESULT" }] },
  });
  const current = await f.history.query({ includeContent: true });
  assert.equal(current.records.length, 1);
  assert.equal(current.records[0].toolName, "sibling");
  const old = await f.history.query({ includeContent: true }, undefined, false, originalLeaf);
  assert.equal(old.records.length, 2);
  assert.doesNotMatch(JSON.stringify(old), /SIBLING_RAW/);
  assert.match(JSON.stringify(old), /ORIGINAL_CHILD_RESULT_PRIVATE_ORIGINAL/);
});

test("malformed final arguments keep the model's raw text instead of looking like an empty call", async (t) => {
  const f = await fixture(t);
  let calls = 0;
  f.session.agent.streamFunction = (model) =>
    ++calls === 1
      ? assistant(
          model,
          [
            {
              type: "toolCall",
              id: "malformed-call",
              name: "caller",
              arguments: {},
              argumentsError: 'Expected a JSON object; received: {"text": "RAW_MALFORMED',
            },
          ],
          "toolUse",
        )
      : assistant(model, [{ type: "text", text: "done" }], "stop");
  await f.session.prompt("Malformed fixture input", { source: "rpc" });
  assert.equal(f.executed, 0);
  const attempt = (await f.history.query({ includeContent: true })).records[0];
  assert.equal(attempt.toolCallId, "malformed-call");
  assert.equal(attempt.status, "failed");
  assert.deepEqual(attempt.arguments.value, {});
  assert.match(attempt.argumentsError, /RAW_MALFORMED/);
  assert.match(attempt.error, /Invalid arguments for tool "caller".*RAW_MALFORMED/s);
});

test("TOOL_CALL_BLOCKED results are recorded with blocked status", async (t) => {
  const f = await fixture(t);
  await f.session.prompt("Seed branch", { source: "rpc" });
  await f.history.requested({ toolCallId: "blocked-call", toolName: "bash", args: { command: "git diff" } });
  await f.history.running({ toolCallId: "blocked-call", toolName: "bash" });
  await f.history.ended({
    toolCallId: "blocked-call",
    toolName: "bash",
    isError: true,
    result: {
      content: [{ type: "text", text: "TOOL_CALL_BLOCKED (command/tool not executed): Apply scoped instructions" }],
    },
  });
  const page = await f.history.query({ includeContent: true });
  const record = page.records.find((entry) => entry.toolCallId === "blocked-call");
  assert.equal(record?.status, "blocked");
});

test("activeTools lists only unsettled top-level calls", async (t) => {
  const f = await fixture(t);
  await f.history.requested({ toolCallId: "done-call", toolName: "read", args: { path: "a.ts" } });
  await f.history.running({ toolCallId: "done-call", toolName: "read" });
  await f.history.ended({
    toolCallId: "done-call",
    toolName: "read",
    result: { content: [{ type: "text", text: "ok" }] },
  });
  await f.history.requested({ toolCallId: "running-call", toolName: "delegate_task", args: { title: "t", task: "x" } });
  await f.history.running({ toolCallId: "running-call", toolName: "delegate_task" });
  await f.history.requested({
    toolCallId: "child-call",
    toolName: "bash",
    parentToolCallId: "running-call",
    args: { command: "ls" },
  });
  assert.deepEqual(f.history.activeTools(), [{ toolCallId: "running-call", toolName: "delegate_task" }]);
  await f.history.ended({
    toolCallId: "running-call",
    toolName: "delegate_task",
    result: { content: [{ type: "text", text: "ok" }] },
  });
  assert.deepEqual(f.history.activeTools(), []);
});
