import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { ScheduledTaskManager } = await importTestBundle("scheduled-task-manager", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "scheduled-task-manager.ts")],
  plugins: [
    {
      name: "stub-rpc-manager",
      setup(build) {
        build.onResolve({ filter: /rpc-manager$/ }, () => ({ path: "rpc-manager", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export async function startRpcSession() { throw new Error('unused in tests'); }",
        }));
      },
    },
  ],
});

function fixture(t, startSession) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-scheduled-manager-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let current = Date.UTC(2026, 2, 10, 0, 0);
  let nextHandle = 1;
  const timers = new Map();
  const events = [];
  const manager = new ScheduledTaskManager(
    { emit: (topic, key, data) => events.push({ topic, key, data }) },
    {
      dataDirectory: dir,
      now: () => current,
      validateCwd: () => {},
      startSession,
      setTimer: (callback, delayMs) => {
        const handle = nextHandle++;
        timers.set(handle, { callback, dueAt: current + delayMs });
        return handle;
      },
      clearTimer: (handle) => void timers.delete(handle),
    },
  );
  return {
    dir,
    manager,
    events,
    pendingTimers: () => timers.size,
    advanceTo(target) {
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.dueAt <= target);
        if (!due.length) break;
        due.sort((left, right) => left[1].dueAt - right[1].dueAt);
        const [handle, timer] = due[0];
        timers.delete(handle);
        current = Math.max(current, timer.dueAt);
        timer.callback();
      }
      current = target;
    },
  };
}

const draft = (extra = {}) => ({
  projectId: "project-a",
  cwd: "/code/alpha",
  name: "Morning check",
  prompt: "Review the working tree",
  cadence: { kind: "every-hours", hours: 1 },
  model: null,
  enabled: true,
  ...extra,
});

const idleSession = async () => ({
  sessionId: "session-a",
  setModel: async () => {},
  runScheduledTurn: async () => {},
});

test("upsert persists, arms and announces the task", async (t) => {
  const { manager, events, pendingTimers } = fixture(t, idleSession);
  const snapshot = manager.upsert(draft());

  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.tasks[0].nextRunAt, Date.UTC(2026, 2, 10, 1, 0));
  assert.equal(pendingTimers(), 1);
  assert.deepEqual(events, [
    { topic: "scheduledTasks.changed", key: "*", data: { projectId: "project-a", cwd: path.resolve("/code/alpha") } },
  ]);
  manager.shutdown();
});

test("a due task runs through the runner and records its result", async (t) => {
  const calls = [];
  const { manager, advanceTo } = fixture(t, async () => ({
    sessionId: "session-due",
    setModel: async (model) => void calls.push(["model", model]),
    runScheduledTurn: async (message) => void calls.push(["turn", message]),
  }));
  const { tasks } = manager.upsert(draft({ model: { provider: "openai", modelId: "gpt-5" } }));

  advanceTo(Date.UTC(2026, 2, 10, 1, 0));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(calls, [
    ["model", { provider: "openai", modelId: "gpt-5" }],
    ["turn", "Review the working tree"],
  ]);
  const [task] = manager.list("project-a", "/code/alpha").tasks;
  assert.equal(task.id, tasks[0].id);
  assert.deepEqual(task.lastRun, { outcome: "ok", at: Date.UTC(2026, 2, 10, 1, 0), sessionId: "session-due" });
  assert.equal(task.nextRunAt, Date.UTC(2026, 2, 10, 2, 0));
  manager.shutdown();
});

test("runNow applies the pinned model before the prompt and records failure without prompting", async (t) => {
  const turns = [];
  const { manager } = fixture(t, async () => ({
    sessionId: "session-manual",
    setModel: async () => {
      throw new Error("Model not found: openai/missing");
    },
    runScheduledTurn: async (message) => void turns.push(message),
  }));
  const { tasks } = manager.upsert(draft({ enabled: false, model: { provider: "openai", modelId: "missing" } }));

  const { result } = await manager.runNow("project-a", "/code/alpha", tasks[0].id);

  assert.equal(result.outcome, "failed");
  assert.match(result.error, /Model not found/);
  assert.deepEqual(turns, []);
  assert.equal(manager.list("project-a", "/code/alpha").tasks[0].lastRun.outcome, "failed");
  manager.shutdown();
});

test("disabling a task disarms it and clears its next run", (t) => {
  const { manager, pendingTimers } = fixture(t, idleSession);
  const { tasks } = manager.upsert(draft());
  const snapshot = manager.setEnabled("project-a", "/code/alpha", tasks[0].id, false);
  assert.equal(snapshot.tasks[0].nextRunAt, null);
  assert.equal(pendingTimers(), 0);
  manager.shutdown();
});

test("shutdown disarms every timer", (t) => {
  const { manager, pendingTimers } = fixture(t, idleSession);
  manager.upsert(draft());
  manager.shutdown();
  assert.equal(pendingTimers(), 0);
});

test("unknown tasks are rejected instead of silently succeeding", (t) => {
  const { manager } = fixture(t, idleSession);
  assert.throws(() => manager.setEnabled("project-a", "/code/alpha", "missing", true), /not found/);
  assert.throws(() => manager.remove("project-a", "/code/alpha", "missing"), /not found/);
  manager.shutdown();
});
