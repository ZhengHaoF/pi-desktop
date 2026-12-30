import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { ScheduledTaskRunner } = await importTestBundle("scheduled-task-runner", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "scheduled-task-runner.ts")],
  plugins: [
    {
      // The runner imports startRpcSession, which drags in the whole host; the
      // tests replace it through the injected starter, so stub the module out.
      name: "stub-rpc-manager",
      setup(build) {
        build.onResolve({ filter: /^\.\.\/rpc-manager$/ }, () => ({ path: "rpc-manager", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export async function startRpcSession() { throw new Error('unused in tests'); }",
        }));
      },
    },
  ],
});

const spec = (id, extra = {}) => ({ id, cwd: `/projects/${id}`, prompt: `run ${id}`, ...extra });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("a run opens a conversation, sends the prompt and reports success", async () => {
  const started = [];
  const turns = [];
  const results = [];
  const runner = new ScheduledTaskRunner({
    startSession: async (input) => {
      started.push(input);
      return {
        sessionId: `session-${input.id}`,
        runScheduledTurn: async (message) => void turns.push(message),
      };
    },
    onRun: (result) => results.push(result),
  });

  const result = await runner.run(spec("a", { projectId: "project-a" }));

  assert.equal(result.outcome, "ok");
  assert.equal(result.sessionId, "session-a");
  assert.deepEqual(started, [{ id: "a", cwd: "/projects/a", prompt: "run a", projectId: "project-a" }]);
  assert.deepEqual(turns, ["run a"], "the task prompt is the turn that runs");
  assert.equal(results.length, 1);
});

test("a pinned model is applied after opening the session and before its prompt", async () => {
  const calls = [];
  const runner = new ScheduledTaskRunner({
    startSession: async () => ({
      sessionId: "session-a",
      setModel: async (model) => void calls.push(["model", model]),
      runScheduledTurn: async (message) => void calls.push(["turn", message]),
    }),
  });

  const result = await runner.run(spec("a", { model: { provider: " openai ", modelId: " gpt-5 " } }));

  assert.equal(result.outcome, "ok");
  assert.deepEqual(calls, [
    ["model", { provider: "openai", modelId: "gpt-5" }],
    ["turn", "run a"],
  ]);
});

test("without a pinned model the session keeps the new-conversation default", async () => {
  let modelChanges = 0;
  const runner = new ScheduledTaskRunner({
    startSession: async () => ({
      sessionId: "session-a",
      setModel: async () => {
        modelChanges += 1;
      },
      runScheduledTurn: async () => {},
    }),
  });

  assert.equal((await runner.run(spec("a"))).outcome, "ok");
  assert.equal(modelChanges, 0);
});

test("an unavailable pinned model fails the run without sending its prompt", async () => {
  const turns = [];
  const runner = new ScheduledTaskRunner({
    startSession: async () => ({
      sessionId: "session-a",
      setModel: async () => {
        throw new Error("Model not found: openai/missing");
      },
      runScheduledTurn: async (message) => void turns.push(message),
    }),
  });

  const result = await runner.run(spec("a", { model: { provider: "openai", modelId: "missing" } }));

  assert.equal(result.outcome, "failed");
  assert.equal(result.sessionId, "session-a");
  assert.match(result.error, /Model not found/);
  assert.deepEqual(turns, []);
});

test("a failing turn is reported, never thrown", async () => {
  const results = [];
  const runner = new ScheduledTaskRunner({
    startSession: async () => ({
      sessionId: "session-a",
      runScheduledTurn: async () => {
        throw new Error("model unavailable");
      },
    }),
    onRun: (result) => results.push(result),
  });

  const result = await runner.run(spec("a"));

  assert.equal(result.outcome, "failed");
  assert.equal(result.error, "model unavailable");
  assert.equal(result.sessionId, "session-a", "the conversation is still reported so the user can open it");
  assert.equal(results.length, 1);
});

test("a failure to start the session is reported with no session id", async () => {
  const runner = new ScheduledTaskRunner({
    startSession: async () => {
      throw new Error("working directory is not a project");
    },
  });

  const result = await runner.run(spec("a"));

  assert.equal(result.outcome, "failed");
  assert.equal(result.error, "working directory is not a project");
  assert.equal(result.sessionId, undefined);
});

test("a task that is still running is skipped instead of piling up", async () => {
  const gate = deferred();
  let starts = 0;
  const runner = new ScheduledTaskRunner({
    startSession: async () => {
      starts += 1;
      return {
        sessionId: "session-a",
        runScheduledTurn: async () => {
          await gate.promise;
        },
      };
    },
  });

  const first = runner.run(spec("a"));
  await Promise.resolve();
  assert.equal(runner.isRunning("a"), true);

  const second = await runner.run(spec("a"));
  assert.equal(second.outcome, "skipped");
  assert.equal(starts, 1, "the second trigger never opened a conversation");

  gate.resolve();
  assert.equal((await first).outcome, "ok");
  assert.equal(runner.isRunning("a"), false);
});

test("different tasks run concurrently", async () => {
  const gates = { a: deferred(), b: deferred() };
  const runner = new ScheduledTaskRunner({
    startSession: async (input) => ({
      sessionId: `session-${input.id}`,
      runScheduledTurn: () => gates[input.id].promise,
    }),
  });

  const first = runner.run(spec("a"));
  const second = runner.run(spec("b"));
  await Promise.resolve();
  assert.equal(runner.isRunning("a"), true);
  assert.equal(runner.isRunning("b"), true);

  gates.a.resolve();
  gates.b.resolve();
  const outcomes = await Promise.all([first, second]);
  assert.deepEqual(
    outcomes.map((result) => result.outcome),
    ["ok", "ok"],
  );
});

test("the running guard is released even when the run fails", async () => {
  const runner = new ScheduledTaskRunner({
    startSession: async () => {
      throw new Error("boom");
    },
  });
  await runner.run(spec("a"));
  assert.equal(runner.isRunning("a"), false, "a failure must not wedge the task forever");
});
