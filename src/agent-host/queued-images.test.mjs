import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { AgentSessionWrapper, QueuedImageTracker } = await importTestBundle("pi-queued-images", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: [
      'export { AgentSessionWrapper } from "./rpc-manager.ts";',
      'export { QueuedImageTracker } from "./queued-images.ts";',
    ].join("\n"),
  },
});

function makeImage(tag) {
  return { type: "image", data: Buffer.from(tag).toString("base64"), mimeType: "image/png" };
}

function makeFakeSession({ streaming = true } = {}) {
  const listeners = new Set();
  const steering = [];
  const followUp = [];
  const calls = [];
  let handleNextAs = null;
  let throwNext = null;

  const emit = (event) => {
    for (const listener of listeners) listener(event);
  };

  const emitQueueUpdate = () => {
    emit({ type: "queue_update", steering: [...steering], followUp: [...followUp] });
  };

  const inner = {
    sessionId: "queued-images-session",
    sessionFile: "",
    isStreaming: streaming,
    isCompacting: false,
    autoCompactionEnabled: false,
    autoRetryEnabled: false,
    get pendingMessageCount() {
      return steering.length + followUp.length;
    },
    model: { provider: "fixture", id: "fixture-vision", input: ["text", "image"] },
    systemPrompt: "",
    agent: { state: {} },
    getContextUsage: () => undefined,
    getSteeringMessages: () => steering,
    getFollowUpMessages: () => followUp,
    sessionManager: { getBranch: () => [], getHeader: () => ({ cwd: process.cwd() }), getCwd: () => process.cwd() },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clearQueue() {
      const result = { steering: [...steering], followUp: [...followUp] };
      steering.length = 0;
      followUp.length = 0;
      emitQueueUpdate();
      return result;
    },
    async prompt(message, options) {
      calls.push({ kind: "prompt", message, options });
      if (throwNext) {
        const err = throwNext;
        throwNext = null;
        throw err;
      }
      if (handleNextAs) {
        const mode = handleNextAs;
        handleNextAs = null;
        options?.preflightResult?.(mode);
        return;
      }
      if (options?.streamingBehavior === "steer") {
        steering.push(message);
        emitQueueUpdate();
        options?.preflightResult?.("queued");
        return;
      }
      if (options?.streamingBehavior === "followUp") {
        followUp.push(message);
        emitQueueUpdate();
        options?.preflightResult?.("queued");
        return;
      }
      options?.preflightResult?.("started");
    },
    async steer(message, images) {
      calls.push({ kind: "steer", message, images });
      if (throwNext) {
        const err = throwNext;
        throwNext = null;
        throw err;
      }
      if (handleNextAs === "handled") {
        handleNextAs = null;
        return "handled";
      }
      await Promise.resolve();
      steering.push(message);
      emitQueueUpdate();
      return "queued";
    },
    async followUp(message, images) {
      calls.push({ kind: "followUp", message, images });
      if (throwNext) {
        const err = throwNext;
        throwNext = null;
        throw err;
      }
      if (handleNextAs === "handled") {
        handleNextAs = null;
        return "handled";
      }
      await Promise.resolve();
      followUp.push(message);
      emitQueueUpdate();
      return "queued";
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
    activeCustomUis: new Map(),
    pendingUiRequests: new Map(),
    destroyCallbacks: new Set(),
    promptPolicy: { setGoalSection: () => {}, resolve: (value) => value },
    modelSelection: { assertReady: () => {}, snapshot: () => undefined },
    modelConfig: { sync: async () => {} },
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
  wrapper.withExternalChannelSource = (event) => event;

  const emitted = [];
  wrapper.onEvent((event) => emitted.push(event));
  wrapper.start();

  return {
    wrapper,
    inner,
    calls,
    emitted,
    consumeHead(lane) {
      const target = lane === "steering" ? steering : followUp;
      const text = target.shift();
      emitQueueUpdate();
      emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text }] } });
    },
    extensionEnqueue(lane, text) {
      const target = lane === "steering" ? steering : followUp;
      target.push(text);
      emitQueueUpdate();
    },
    setNextHandledAs(mode) {
      handleNextAs = mode;
    },
    setNextThrow(error) {
      throwNext = error;
    },
  };
}

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

test("follow_up, steer, and streaming prompt preserve images across queue_update, get_state, and clear_queue", async () => {
  const { wrapper, emitted } = makeFakeSession({ streaming: true });
  const imgA = makeImage("a");
  const imgB = makeImage("b");
  const imgC = makeImage("c");

  await wrapper.send({ type: "follow_up", message: "", images: [imgA] });
  await wrapper.send({ type: "follow_up", message: "with text", images: [imgB, imgC] });
  await wrapper.send({ type: "steer", message: "/skill:review", images: [imgA] });
  await wrapper.send({ type: "prompt", message: "queued prompt", streamingBehavior: "followUp", images: [imgC] });
  await settle();

  const lastUpdate = emitted.filter((e) => e.type === "queue_update").at(-1);
  assert.deepEqual(lastUpdate.steering, ["/skill:review"]);
  assert.deepEqual(lastUpdate.steeringImageCounts, [1]);
  assert.deepEqual(lastUpdate.followUp, ["", "with text", "queued prompt"]);
  assert.deepEqual(lastUpdate.followUpImageCounts, [1, 2, 1]);

  const state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(state.queuedMessages, {
    steering: ["/skill:review"],
    followUp: ["", "with text", "queued prompt"],
    steeringImageCounts: [1],
    followUpImageCounts: [1, 2, 1],
  });

  const cleared = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(cleared, {
    steering: ["/skill:review"],
    followUp: ["", "with text", "queued prompt"],
    steeringImages: [[imgA]],
    followUpImages: [[imgA], [imgB, imgC], [imgC]],
  });

  const stateAfterClear = await wrapper.send({ type: "get_state" });
  assert.deepEqual(stateAfterClear.queuedMessages, { steering: [], followUp: [] });
});

test("FIFO consumption of duplicate empty-text image-only follow-ups keeps the tail entry's images", async () => {
  const { wrapper, emitted, consumeHead } = makeFakeSession({ streaming: true });
  const imgFirst = makeImage("first");
  const imgSecond = makeImage("second");

  await wrapper.send({ type: "follow_up", message: "", images: [imgFirst] });
  await wrapper.send({ type: "follow_up", message: "", images: [imgSecond] });

  consumeHead("followUp");

  const lastUpdate = emitted.filter((e) => e.type === "queue_update").at(-1);
  assert.deepEqual(lastUpdate.followUp, [""]);
  assert.deepEqual(lastUpdate.followUpImageCounts, [1]);

  const cleared = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(cleared, {
    steering: [],
    followUp: [""],
    followUpImages: [[imgSecond]],
  });
});

test("intercepted, rejected, started, or idle-fallback sends never leak phantom queued images", async () => {
  const { wrapper, setNextHandledAs, setNextThrow } = makeFakeSession({ streaming: true });
  const imgA = makeImage("a");
  const imgB = makeImage("b");

  setNextHandledAs("handled");
  await wrapper.send({ type: "follow_up", message: "handled by ext", images: [imgA] });

  setNextThrow(new Error("ext command cannot be queued"));
  await assert.rejects(() => wrapper.send({ type: "steer", message: "/ext", images: [imgA] }));

  setNextHandledAs("started");
  await wrapper.send({ type: "prompt", message: "became idle", streamingBehavior: "followUp", images: [imgA] });
  await settle();

  await wrapper.send({ type: "follow_up", message: "real", images: [imgB] });
  const cleared = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(cleared, {
    steering: [],
    followUp: ["real"],
    followUpImages: [[imgB]],
  });

  const idle = makeFakeSession({ streaming: false });
  await idle.wrapper.send({ type: "follow_up", message: "idle immediate", images: [imgA] });
  await settle();
  const idleState = await idle.wrapper.send({ type: "get_state" });
  assert.deepEqual(idleState.queuedMessages, { steering: [], followUp: [] });
});

test("extension-inserted queue items stay aligned with wrapper-tracked image entries", async () => {
  const { wrapper, extensionEnqueue, consumeHead } = makeFakeSession({ streaming: true });
  const img = makeImage("user-img");

  await wrapper.send({ type: "follow_up", message: "usermsg", images: [img] });
  extensionEnqueue("followUp", "extmsg");

  consumeHead("followUp"); // consumes "usermsg"
  const cleared = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(cleared, {
    steering: [],
    followUp: ["extmsg"],
  });
});

test("QueuedImageTracker omits count and image fields when queues contain text only", () => {
  const tracker = new QueuedImageTracker();
  const update = tracker.onQueueUpdate({ type: "queue_update", steering: ["a"], followUp: ["b"] });
  assert.deepEqual(update, { type: "queue_update", steering: ["a"], followUp: ["b"] });
  assert.deepEqual(tracker.snapshot(["a"], ["b"]), { steering: ["a"], followUp: ["b"] });
  assert.deepEqual(tracker.takeForClear(["a"], ["b"]), {});
});
