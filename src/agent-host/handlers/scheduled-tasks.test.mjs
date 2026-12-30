import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { createScheduledTaskHandlers } = await importTestBundle("scheduled-task-handlers", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "scheduled-tasks.ts")],
});

function fakeManager() {
  const calls = [];
  return {
    calls,
    manager: {
      list: (projectId, cwd) => {
        calls.push(["list", projectId, cwd]);
        return { tasks: [] };
      },
      upsert: (task) => {
        calls.push(["upsert", task]);
        return { tasks: [] };
      },
      remove: (projectId, cwd, taskId) => {
        calls.push(["remove", projectId, cwd, taskId]);
        return { tasks: [] };
      },
      setEnabled: (projectId, cwd, taskId, enabled) => {
        calls.push(["setEnabled", projectId, cwd, taskId, enabled]);
        return { tasks: [] };
      },
      runNow: async (projectId, cwd, taskId) => {
        calls.push(["runNow", projectId, cwd, taskId]);
        return { result: { taskId, outcome: "ok", startedAt: 1, finishedAt: 2 } };
      },
    },
  };
}

test("handlers delegate with the contract params", async () => {
  const { manager, calls } = fakeManager();
  const handlers = createScheduledTaskHandlers(manager);

  await handlers.list({ projectId: "project-a", cwd: "/code/alpha" });
  await handlers.upsert({ task: { id: "task-1" } });
  await handlers.remove({ projectId: "project-a", cwd: "/code/alpha", taskId: "task-1" });
  await handlers.setEnabled({ projectId: "project-a", cwd: "/code/alpha", taskId: "task-1", enabled: false });
  await handlers.runNow({ projectId: "project-a", cwd: "/code/alpha", taskId: "task-1" });

  assert.deepEqual(calls, [
    ["list", "project-a", "/code/alpha"],
    ["upsert", { id: "task-1" }],
    ["remove", "project-a", "/code/alpha", "task-1"],
    ["setEnabled", "project-a", "/code/alpha", "task-1", false],
    ["runNow", "project-a", "/code/alpha", "task-1"],
  ]);
});

test("malformed params are rejected before reaching the manager", async () => {
  const { manager, calls } = fakeManager();
  const handlers = createScheduledTaskHandlers(manager);

  await assert.rejects(() => handlers.list({ projectId: "", cwd: "/code/alpha" }), /projectId is required/);
  await assert.rejects(() => handlers.upsert({ task: null }), /Scheduled task is required/);
  await assert.rejects(
    () => handlers.setEnabled({ projectId: "project-a", cwd: "/code/alpha", taskId: "task-1", enabled: "yes" }),
    /enabled must be a boolean/,
  );
  assert.deepEqual(calls, []);
});
