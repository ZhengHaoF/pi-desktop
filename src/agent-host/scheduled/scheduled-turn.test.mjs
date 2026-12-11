// The scheduled turn is the one piece of host code that actually reaches the
// agent, so it is exercised against a fake inner session rather than stubbed out
// entirely. Constructor bypass mirrors steer-idle-fallback.test.mjs: the real
// constructor wires SDK services this contract does not depend on.

import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { AgentSessionWrapper } = await importTestBundle("scheduled-turn", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: 'export {AgentSessionWrapper} from "../rpc-manager.ts";',
  },
});

function makeWrapper({ streaming = false } = {}) {
  const calls = [];
  let releasePrompt;
  const promptGate = new Promise((resolve) => {
    releasePrompt = resolve;
  });
  let gatePrompt = false;

  const inner = {
    sessionId: "fixture-session",
    sessionFile: "",
    isStreaming: streaming,
    isCompacting: false,
    pendingMessageCount: 0,
    sessionManager: { getBranch: () => [], appendCustomEntry: () => "entry" },
    async waitForIdle() {
      calls.push({ kind: "waitForIdle" });
    },
    async prompt(message, options) {
      calls.push({ kind: "prompt", message, options });
      if (gatePrompt) await promptGate;
    },
  };

  const wrapper = Object.create(AgentSessionWrapper.prototype);
  Object.assign(wrapper, {
    inner,
    listeners: [],
    _alive: true,
    promptRunning: false,
    queuedTurnCount: 0,
    turnTail: Promise.resolve(),
    forceEmptySystemPrompt: false,
    extensionStatuses: new Map(),
    runtimeDiagnosticStatuses: new Map(),
    extensionWidgets: new Map(),
    modelSelection: {
      assertReady: () => calls.push({ kind: "assertReady" }),
      snapshot: () => undefined,
    },
    modelConfig: {
      sync: async () => calls.push({ kind: "sync" }),
    },
    dialogs: {
      waiting: false,
      snapshot: () => [],
      answer: () => {},
      cancelAll: () => {},
      ask: () => Promise.resolve(),
    },
    editor: { pending: undefined, bindings: {} },
  });
  wrapper.resetIdleTimer = () => {};
  wrapper.shouldWaitForExtensions = () => false;

  return {
    wrapper,
    calls,
    gatePrompt() {
      gatePrompt = true;
      return releasePrompt;
    },
  };
}

test("a scheduled turn prepares the model, then prompts as a plain local turn", async () => {
  const { wrapper, calls } = makeWrapper();
  await wrapper.runScheduledTurn("check the working tree");

  assert.deepEqual(
    calls.map((call) => call.kind),
    ["sync", "assertReady", "prompt"],
    "model config is synced before the prompt is sent",
  );
  const prompt = calls.at(-1);
  assert.equal(prompt.message, "check the working tree");
  // No channel tagging: a scheduled task is not an inbound IM message, so the
  // user bubble must render like any other local message.
  assert.deepEqual(prompt.options, { source: "rpc" });
});

test("a scheduled turn waits for a running turn instead of interleaving", async () => {
  const { wrapper, calls } = makeWrapper({ streaming: true });
  await wrapper.runScheduledTurn("go");
  assert.deepEqual(
    calls.map((call) => call.kind),
    ["waitForIdle", "sync", "assertReady", "prompt"],
    "the scheduled prompt must not cut into a streaming turn",
  );
});

test("a scheduled turn resolves only once the agent finishes, so the outcome is real", async () => {
  const { wrapper, calls, gatePrompt } = makeWrapper();
  const release = gatePrompt();
  let settled = false;
  const turn = wrapper.runScheduledTurn("long task").then(() => {
    settled = true;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.at(-1).kind, "prompt");
  assert.equal(settled, false, "the scheduler must not record a result before the turn ends");

  release();
  await turn;
  assert.equal(settled, true);
});

test("a failing scheduled turn rejects so the runner can record the failure", async () => {
  const { wrapper } = makeWrapper();
  wrapper.inner.prompt = async () => {
    throw new Error("model unavailable");
  };
  await assert.rejects(() => wrapper.runScheduledTurn("go"), /model unavailable/);
});
