import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionServices,
} from "@earendil-works/pi-coding-agent";
import { importTestBundle } from "#test-bundle";
import { installRetryClassification, isRetryableProviderError } from "./session-retry-classification.ts";

// The Desktop wraps every local session in AgentSessionWrapper; that wrapper is where the retry
// classification extension is installed, so the policy tests must go through it.
const { AgentSessionWrapper } = await importTestBundle("pi-session-retry-classification", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "rpc-manager.ts")],
});

const usage = {
  input: 1,
  output: 1,
  totalTokens: 2,
  cacheRead: 0,
  cacheWrite: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const MISSED = "Upstream response stream ended before completion";
// Recorded verbatim on this machine: the reply-loop guard wraps a 502 whose tail is retry guidance,
// which the SDK's retryable list would otherwise accept on its own.
const LOOP_STOP =
  "这条回复已停止：模型的正文陷入了循环，最近 128 行和句子在重复同一段 24 行的内容，至少四遍；请重新提问，或在 设置 › 模型 › 回复 › 停止循环的回复 中关闭这项检查 (502: you can retry your request)";

function failedTurn(errorMessage) {
  return {
    role: "assistant",
    content: [{ type: "text", text: "Partial answer" }],
    usage,
    timestamp: Date.now(),
    stopReason: "error",
    errorMessage,
  };
}

function completedTurn() {
  return {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    usage,
    timestamp: Date.now(),
    stopReason: "stop",
  };
}

/**
 * A real AgentSession whose provider stream replays `responses` (the last one repeats). The
 * wrapper is not started: the session classifies retries itself and the wrapper constructor is the
 * production installation point.
 */
async function fixture(t, { retry, responses }) {
  const root = mkdtempSync(path.join(tmpdir(), "pi-retry-classification-"));
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
    credentials: {
      async read() {},
      async list() {
        return [];
      },
      async modify() {
        throw Error("read-only");
      },
      async delete() {
        throw Error("read-only");
      },
    },
  });
  await runtime.setRuntimeApiKey("anthropic", "offline-fixture");
  const manager = SessionManager.create(root, path.join(root, "sessions"));
  const services = await createAgentSessionServices({
    cwd: root,
    agentDir: root,
    modelRuntime: runtime,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off", retry }),
    resourceLoaderOptions: {
      noSkills: true,
      noContextFiles: true,
      noThemes: true,
      noPromptTemplates: true,
      extensionFactories: [],
    },
  });
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    tools: [],
    model: runtime.getModel("anthropic", "claude-sonnet-5-5"),
  });
  await session.bindExtensions({ mode: "rpc" });
  const wrapper = new AgentSessionWrapper(session, [], () => {});
  t.after(async () => {
    await wrapper.dispose();
    await runtime.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  const events = [];
  session.subscribe((event) => events.push(event));
  const calls = [];
  session.agent.streamFunction = (physical) => {
    const queued = responses[Math.min(calls.length, responses.length - 1)];
    calls.push(queued.errorMessage);
    const message = { ...queued, api: physical.api, provider: physical.provider, model: physical.id };
    const stream = createAssistantMessageEventStream();
    globalThis.queueMicrotask(() => {
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
    });
    return stream;
  };
  return { session, manager, events, calls, retryEvents: () => events.filter((e) => e.type.startsWith("auto_retry")) };
}

function lastAssistant(manager) {
  return manager
    .getEntries()
    .filter((entry) => entry.type === "message" && entry.message.role === "assistant")
    .at(-1)?.message;
}

test("classification retries the premature stream endings the SDK misses", () => {
  const retryable = (errorMessage) => isRetryableProviderError({ stopReason: "error", errorMessage });
  for (const errorMessage of [
    MISSED,
    "Response stream ended before completion.",
    "Upstream response stream ended before the completion of the answer",
    "upstream SSE stream ended before completing the response",
    "stream ended before it was complete",
    // Already on the SDK list: unchanged behaviour must survive the extension.
    "Upstream response stream was interrupted",
    "Stream ended without finish_reason",
    "429 Too Many Requests",
    "502 Bad Gateway",
  ])
    assert.equal(retryable(errorMessage), true, errorMessage);

  for (const errorMessage of [
    "quota exceeded: retry after the reset",
    "insufficient_quota",
    "Monthly usage limit reached",
    "GoUsageLimitError: free tier exhausted",
    "Incorrect API key provided: sk-test",
    "401 Unauthorized",
    "这条回复已停止：达到本轮回复上限",
    LOOP_STOP,
    "Premature close",
    "Upstream response stream ended before completion, quota exceeded", // SDK veto keeps precedence
    MISSED + " " + LOOP_STOP, // the loop-stop marker wins over the retryable phrasing
  ])
    assert.equal(retryable(errorMessage), false, errorMessage);

  assert.equal(isRetryableProviderError({ stopReason: "stop", errorMessage: MISSED }), false);
  assert.equal(isRetryableProviderError({ stopReason: "aborted", errorMessage: MISSED }), false);
  assert.equal(isRetryableProviderError({ stopReason: "error" }), false);
});

test("a dropped stream is retried once and its failed attempt leaves model context", async (t) => {
  const f = await fixture(t, {
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, maxAgentDelayMs: 1 },
    responses: [failedTurn(MISSED), completedTurn()],
  });
  // The wrapper constructor installed the classifier; no manual wiring in this test.
  assert.equal(Object.hasOwn(f.session, "_isRetryableError"), true);

  await f.session.prompt("fixture", { source: "rpc" });

  const [retry] = f.retryEvents();
  assert.equal(retry.type, "auto_retry_start");
  assert.equal(retry.attempt, 1);
  assert.equal(retry.maxAttempts, 2);
  assert.equal(retry.errorMessage, MISSED);
  assert.deepEqual(f.calls, [MISSED, undefined]);
  assert.equal(lastAssistant(f.manager).stopReason, "stop");

  // Pi keeps the failed attempt in raw history but persistently omits it (and anything it already
  // produced) from model context, the same contract it applies to "stream was interrupted".
  const failed = f.manager
    .getEntries()
    .find(
      (entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error",
    );
  assert.ok(failed);
  assert.equal(failed.message.content[0].text, "Partial answer");
  assert.equal(
    f.manager
      .getEntries()
      .filter((e) => e.type === "context_edit" && e.targetId === failed.id && e.replacement === null).length,
    1,
  );
  assert.equal(
    f.manager
      .buildSessionProjection()
      .messages.some((message) => message.role === "assistant" && message.stopReason === "error"),
    false,
  );
});

test("retry disabled keeps the dropped stream terminal", async (t) => {
  const f = await fixture(t, { retry: { enabled: false }, responses: [failedTurn(MISSED), completedTurn()] });
  await f.session.prompt("fixture", { source: "rpc" });
  assert.deepEqual(f.retryEvents(), []);
  assert.deepEqual(f.calls, [MISSED]);
  assert.equal(lastAssistant(f.manager).stopReason, "error");
  assert.equal(lastAssistant(f.manager).errorMessage, MISSED);
});

test("maxRetries bounds the retries of a dropped stream", async (t) => {
  const f = await fixture(t, {
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 1 },
    responses: [failedTurn(MISSED)],
  });
  await f.session.prompt("fixture", { source: "rpc" });
  assert.deepEqual(
    f.retryEvents().map(({ type, attempt, success, finalError }) => ({ type, attempt, success, finalError })),
    [
      { type: "auto_retry_start", attempt: 1, success: undefined, finalError: undefined },
      { type: "auto_retry_end", attempt: 1, success: false, finalError: MISSED },
    ],
  );
  assert.deepEqual(f.calls, [MISSED, MISSED]);
  assert.equal(lastAssistant(f.manager).stopReason, "error");
});

for (const [label, errorMessage] of [
  ["quota", "429 quota exceeded for this billing cycle"],
  ["auth", "Incorrect API key provided: sk-test"],
  ["loop guard", LOOP_STOP],
])
  test(`a ${label} failure stays terminal with retry enabled`, async (t) => {
    const f = await fixture(t, {
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, maxAgentDelayMs: 1 },
      responses: [failedTurn(errorMessage), completedTurn()],
    });
    await f.session.prompt("fixture", { source: "rpc" });
    assert.deepEqual(f.retryEvents(), []);
    assert.deepEqual(f.calls, [errorMessage]);
    assert.equal(lastAssistant(f.manager).stopReason, "error");
    assert.equal(lastAssistant(f.manager).errorMessage, errorMessage);
  });

test("installing twice wraps once and sessions without the hook keep the SDK classifier", (t) => {
  const classified = [];
  const fake = {
    _isRetryableError(message) {
      classified.push(message.errorMessage);
      return false;
    },
  };
  installRetryClassification(fake);
  installRetryClassification(fake);
  assert.equal(fake._isRetryableError({ stopReason: "error", errorMessage: MISSED }), false);
  // One delegation per call proves the second install did not stack another wrapper.
  assert.deepEqual(classified, ["Upstream response stream was interrupted"]);

  const warn = t.mock.method(console, "warn", () => {});
  const bare = {};
  installRetryClassification(bare);
  assert.equal(Object.hasOwn(bare, "_isRetryableError"), false);
  assert.equal(warn.mock.callCount(), 1);
});
