import assert from "node:assert/strict";
import test from "node:test";
import { createTodoWriteTool, decideTodoBeforeSettle, formatTodoList } from "./todo-tool.ts";
import { MAX_TODO_ITEMS, TODO_CLEAR_CUSTOM_TYPE, TODO_NUDGE_CUSTOM_TYPE, TODO_WRITE_TOOL_NAME } from "./todo-plan.ts";

const items = [
  { content: "Read the projection", status: "completed" },
  { content: "Add the tool", status: "in_progress" },
  { content: "Render the panel", status: "pending" },
];

function execute(todos) {
  return createTodoWriteTool().execute("call-1", { todos }, undefined, undefined, { hasUI: true, ui: {} });
}

test("declares a parallel tool that writes the whole list", () => {
  const tool = createTodoWriteTool();
  assert.equal(tool.name, "todo_write");
  assert.equal(tool.executionMode, "parallel");
  assert.match(tool.description, /complete list/);
  assert.ok(tool.promptGuidelines.some((rule) => /finalize|completed/i.test(rule)));
  assert.equal(tool.parameters.properties.todos.maxItems, MAX_TODO_ITEMS);
});

test("returns the plan in details so the host can project it later", async () => {
  const result = await execute(items);
  assert.deepEqual(result.details, { todos: items });
  assert.equal(
    result.content[0].text,
    ["Plan (1/3 completed):", "- [x] Read the projection", "- [~] Add the tool", "- [ ] Render the panel"].join("\n"),
  );
});

test("an empty list clears the plan", async () => {
  const result = await execute([]);
  assert.deepEqual(result.details, { todos: [] });
  assert.equal(result.content[0].text, "Plan cleared.");
});

test("rejects invalid items before the model sees a broken panel", async () => {
  await assert.rejects(() => execute([{ content: "", status: "pending" }]), /non-empty/);
  await assert.rejects(() => execute([{ content: "x", status: "done" }]), /status must be/);
  await assert.rejects(() => execute("nope"), /must be an array/);
  await assert.rejects(() => execute(Array.from({ length: MAX_TODO_ITEMS + 1 }, () => items[0])), /at most 20/);
});

test("trims content so the panel never shows padded rows", async () => {
  const result = await execute([{ content: "  Add the tool  ", status: "in_progress" }]);
  assert.deepEqual(result.details.todos, [{ content: "Add the tool", status: "in_progress" }]);
});

test("formats every status distinctly", () => {
  assert.equal(formatTodoList([]), "Plan cleared.");
  assert.match(formatTodoList([{ content: "a", status: "completed" }]), /- \[x\] a/);
  assert.match(formatTodoList([{ content: "b", status: "in_progress" }]), /- \[~\] b/);
  assert.match(formatTodoList([{ content: "c", status: "pending" }]), /- \[ \] c/);
});

function userEntry(text = "do work") {
  return { id: `u-${Math.random()}`, type: "message", message: { role: "user", content: text } };
}

function todoResultEntry(todos, isError = false) {
  return {
    id: `t-${Math.random()}`,
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "c1",
      toolName: TODO_WRITE_TOOL_NAME,
      isError,
      content: [],
      details: { todos },
    },
  };
}

test("decideTodoBeforeSettle nudges at most once per user turn when in_progress remains", () => {
  const openTodos = [
    { content: "Step 1", status: "completed" },
    { content: "Step 2", status: "in_progress" },
  ];
  const path = [userEntry("run"), todoResultEntry(openTodos)];
  const decision = decideTodoBeforeSettle({ path, goalState: null });
  assert.ok(decision);
  assert.equal(decision.continue, true);
  assert.equal(decision.entries.length, 2);
  assert.equal(decision.entries[0].type, "custom");
  assert.equal(decision.entries[0].customType, TODO_NUDGE_CUSTOM_TYPE);
  assert.equal(decision.entries[1].type, "custom_message");
  assert.equal(decision.entries[1].display, false);

  // Already nudged in the same turn -> never loops.
  assert.equal(decideTodoBeforeSettle({ path: [...path, decision.entries[0]], goalState: null }), null);
  assert.equal(decideTodoBeforeSettle({ path, goalState: null, previousEntries: [decision.entries[0]] }), null);
});

test("decideTodoBeforeSettle stays silent when goal mode owns continuation, plan completed, cleared, or stale", () => {
  const openTodos = [{ content: "Step 1", status: "in_progress" }];
  const sameTurn = [userEntry("run"), todoResultEntry(openTodos)];
  assert.equal(decideTodoBeforeSettle({ path: sameTurn, goalState: { status: "working" } }), null);

  // Previous turn had todo_write, current turn did not touch todo_write -> silent.
  assert.equal(decideTodoBeforeSettle({ path: [...sameTurn, userEntry("question?")], goalState: null }), null);

  // All completed -> silent.
  assert.equal(
    decideTodoBeforeSettle({
      path: [userEntry("run"), todoResultEntry([{ content: "Step 1", status: "completed" }])],
      goalState: null,
    }),
    null,
  );

  // Cleared -> silent.
  assert.equal(
    decideTodoBeforeSettle({
      path: [...sameTurn, { id: "c-clear", type: "custom", customType: TODO_CLEAR_CUSTOM_TYPE, data: { version: 1 } }],
      goalState: null,
    }),
    null,
  );

  // Only errored todo_write this turn -> silent.
  assert.equal(
    decideTodoBeforeSettle({
      path: [userEntry("run"), todoResultEntry(openTodos, true)],
      goalState: null,
    }),
    null,
  );
});

function assistantEntry(overrides = {}) {
  return {
    id: `a-${Math.random()}`,
    type: "message",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [],
      ...overrides,
    },
  };
}

function toolResultEntry(toolName) {
  return {
    id: `tr-${Math.random()}`,
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: `c-${Math.random()}`,
      toolName,
      isError: false,
      content: [],
    },
  };
}

test("decideTodoBeforeSettle skips nudge after consecutive identical todo_write calls at the end of a turn", () => {
  const openTodos = [
    { content: "Stage 1", status: "completed" },
    { content: "Commit", status: "in_progress" },
  ];
  const sameArgs = [
    userEntry("commit"),
    todoResultEntry(openTodos),
    todoResultEntry([
      { content: "Stage 1", status: "completed" },
      { content: "Commit", status: "in_progress" },
    ]),
    assistantEntry({ usage: { totalTokens: 500 } }),
  ];
  assert.equal(decideTodoBeforeSettle({ path: sameArgs, goalState: null }), null);

  // Repeated across assistant turns with no other tool in between -> silent.
  const acrossTurns = [
    userEntry("commit"),
    todoResultEntry(openTodos),
    assistantEntry({ stopReason: "toolUse", usage: { totalTokens: 500 } }),
    todoResultEntry(openTodos),
    assistantEntry({ usage: { totalTokens: 500 } }),
  ];
  assert.equal(decideTodoBeforeSettle({ path: acrossTurns, goalState: null }), null);

  // Different trailing todo_write snapshots -> still nudges.
  const progressed = [
    userEntry("commit"),
    todoResultEntry([{ content: "Commit", status: "in_progress" }]),
    todoResultEntry(openTodos),
    assistantEntry({ usage: { totalTokens: 500 } }),
  ];
  assert.ok(decideTodoBeforeSettle({ path: progressed, goalState: null }));

  // Another tool between identical todo_write calls -> still nudges.
  const interleaved = [
    userEntry("commit"),
    todoResultEntry(openTodos),
    toolResultEntry("bash"),
    todoResultEntry(openTodos),
    assistantEntry({ usage: { totalTokens: 500 } }),
  ];
  assert.ok(decideTodoBeforeSettle({ path: interleaved, goalState: null }));

  // Trailing typo variation after two identical calls -> still silent.
  const typoTail = [
    userEntry("commit"),
    todoResultEntry(openTodos),
    todoResultEntry(openTodos),
    todoResultEntry([
      { content: "Stage 1", status: "completed" },
      { content: "Commit (typo)", status: "in_progress" },
    ]),
    assistantEntry({ usage: { totalTokens: 500 } }),
  ];
  assert.equal(decideTodoBeforeSettle({ path: typoTail, goalState: null }), null);
});

test("decideTodoBeforeSettle skips nudge on synthetic zero-token stop messages", () => {
  const openTodos = [{ content: "Commit", status: "in_progress" }];
  // Proxy loop-breaker synthetic stop (e.g. magpie): stopReason="stop" with totalTokens=0.
  assert.equal(
    decideTodoBeforeSettle({
      path: [
        userEntry("commit"),
        todoResultEntry(openTodos),
        assistantEntry({ stopReason: "stop", usage: { totalTokens: 0 } }),
      ],
      goalState: null,
    }),
    null,
  );

  // Real assistant stop with positive usage -> still nudges.
  assert.ok(
    decideTodoBeforeSettle({
      path: [
        userEntry("commit"),
        todoResultEntry(openTodos),
        assistantEntry({ stopReason: "stop", usage: { totalTokens: 1200 } }),
      ],
      goalState: null,
    }),
  );

  // Minimal assistant entry without usage field -> still nudges.
  assert.ok(
    decideTodoBeforeSettle({
      path: [userEntry("commit"), todoResultEntry(openTodos), assistantEntry({ stopReason: "stop" })],
      goalState: null,
    }),
  );
});
