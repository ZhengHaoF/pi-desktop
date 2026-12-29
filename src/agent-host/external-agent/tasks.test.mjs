import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const bundle = await importTestBundle("external-agent-tasks", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: [
      'export { ExternalTaskRegistry, EXTERNAL_AGENT_MAX_REWORK_ROUNDS } from "./tasks.ts";',
      'export { EXTERNAL_AGENT_MAX_CONCURRENT_TASKS } from "./policy.ts";',
    ].join("\n"),
  },
});
const { ExternalTaskRegistry, EXTERNAL_AGENT_MAX_REWORK_ROUNDS, EXTERNAL_AGENT_MAX_CONCURRENT_TASKS } = bundle;

function makeRegistry(started, options = {}) {
  let clock = 1000;
  let seq = 0;
  return new ExternalTaskRegistry({
    now: () => (clock += 10),
    newId: () => `task-${++seq}`,
    onStart: (task) => {
      started.push(task.taskId);
    },
    ...options,
  });
}

test("defaults: concurrency cap 4 and rework cap 2", () => {
  assert.equal(EXTERNAL_AGENT_MAX_CONCURRENT_TASKS, 4);
  assert.equal(EXTERNAL_AGENT_MAX_REWORK_ROUNDS, 2);
  const registry = makeRegistry([]);
  assert.equal(registry.maxRunning, 4);
});

test("enqueue starts immediately up to the cap, then queues FIFO", () => {
  const started = [];
  const registry = makeRegistry(started);
  const tasks = [];
  for (let i = 0; i < 6; i += 1) {
    tasks.push(registry.enqueue({ kind: "delegate", mode: "worker", title: `t${i}` }));
  }
  assert.deepEqual(started, ["task-1", "task-2", "task-3", "task-4"]);
  assert.equal(registry.get("task-5").status, "queued");
  assert.equal(registry.get("task-6").status, "queued");
  assert.equal(registry.runningCount(), 4);

  // Freeing a slot starts the oldest queued task first (FIFO).
  registry.update("task-2", { status: "done" });
  assert.deepEqual(started, ["task-1", "task-2", "task-3", "task-4", "task-5"]);
  assert.equal(registry.get("task-5").status, "running");
  assert.ok(registry.get("task-5").startedAt !== undefined);
  assert.equal(registry.get("task-6").status, "queued");

  registry.update("task-1", { status: "needs_input" });
  assert.equal(registry.get("task-6").status, "running");
  assert.equal(registry.runningCount(), 4);
});

test("waiting_user holds its slot; terminal statuses stamp endedAt", () => {
  const started = [];
  const registry = makeRegistry(started);
  for (let i = 0; i < 5; i += 1) registry.enqueue({ kind: "delegate", mode: "worker" });
  registry.update("task-1", { status: "waiting_user" });
  assert.equal(registry.get("task-5").status, "queued");
  assert.equal(registry.runningCount(), 4);

  const done = registry.update("task-1", { status: "done" });
  assert.ok(done.endedAt !== undefined);
  assert.equal(registry.get("task-5").status, "running");
});

test("session-kind tasks never consume delegate slots", () => {
  const started = [];
  const registry = makeRegistry(started);
  const session = registry.registerSession({ sessionId: "sess-1", mode: "raw", status: "running" });
  assert.equal(session.kind, "session");
  assert.equal(registry.runningCount(), 0);
  for (let i = 0; i < 4; i += 1) registry.enqueue({ kind: "delegate", mode: "worker" });
  assert.equal(started.length, 4);
  assert.equal(registry.runningCount(), 4);
});

test("isExternalSession tracks registered session ids", () => {
  const registry = makeRegistry([]);
  assert.equal(registry.isExternalSession("sess-9"), false);
  const task = registry.enqueue({ kind: "delegate", mode: "worker", taskId: "fixed-1" });
  assert.equal(task.taskId, "fixed-1");
  assert.equal(registry.isExternalSession("sess-9"), false);
  registry.update("fixed-1", { sessionId: "sess-9" });
  assert.equal(registry.isExternalSession("sess-9"), true);
  assert.equal(registry.getBySessionId("sess-9").taskId, "fixed-1");
  registry.registerSession({ sessionId: "sess-10", mode: "worker" });
  assert.equal(registry.isExternalSession("sess-10"), true);
});

test("onUpdate listeners observe transitions in order; unsubscribe works", () => {
  const registry = makeRegistry([]);
  const seen = [];
  const unsubscribe = registry.onUpdate((task) => seen.push(`${task.taskId}:${task.status}`));
  registry.enqueue({ kind: "delegate", mode: "worker" });
  registry.update("task-1", { status: "waiting_user" });
  registry.update("task-1", { status: "done", sessionId: "sess-1" });
  unsubscribe();
  registry.update("task-1", { status: "failed" });
  assert.deepEqual(seen, ["task-1:queued", "task-1:running", "task-1:waiting_user", "task-1:done"]);
});

test("whenSessionReady resolves with the session once onStart reports it", async () => {
  const started = [];
  const registry = makeRegistry(started);
  const task = registry.enqueue({ kind: "delegate", mode: "worker" });
  const ready = registry.whenSessionReady(task.taskId);
  registry.update(task.taskId, { sessionId: "sess-42" });
  const resolved = await ready;
  assert.equal(resolved.sessionId, "sess-42");
});

test("a throwing onStart marks the task failed with a handoff summary", async () => {
  const registry = new ExternalTaskRegistry({
    onStart: async () => {
      throw new Error("agent.new exploded");
    },
  });
  const task = registry.enqueue({ kind: "delegate", mode: "worker" });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const failed = registry.get(task.taskId);
  assert.equal(failed.status, "failed");
  assert.match(failed.lastHandoff.summary, /failed to start: agent\.new exploded/);
  assert.ok(failed.endedAt !== undefined);
});

test("list filters by status and sorts by creation time", () => {
  const registry = makeRegistry([]);
  registry.enqueue({ kind: "delegate", mode: "worker" });
  registry.enqueue({ kind: "delegate", mode: "worker" });
  registry.update("task-1", { status: "done" });
  assert.deepEqual(
    registry.list("done").map((t) => t.taskId),
    ["task-1"],
  );
  assert.deepEqual(
    registry.list().map((t) => t.taskId),
    ["task-1", "task-2"],
  );
});
