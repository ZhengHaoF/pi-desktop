import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { createModelCallTimingExtension } from "./model-call-timing.ts";

function fakePi() {
  const handlers = new Map();
  return {
    handlers,
    on(event, handler) {
      handlers.set(event, handler);
    },
  };
}

function assistantMessage(overrides = {}) {
  return {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    usage: {
      input: 10,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...overrides,
  };
}

function withClock(start, run) {
  const realNow = performance.now.bind(performance);
  let now = start;
  performance.now = () => now;
  try {
    run((advance) => {
      now += advance;
    });
  } finally {
    performance.now = realNow;
  }
}

test("attaches duration and first-token timing to the final message usage", () => {
  withClock(1_000, (advance) => {
    const pi = fakePi();
    createModelCallTimingExtension().factory(pi);
    pi.handlers.get("message_start")({ message: assistantMessage({ content: [] }) });
    advance(80);
    pi.handlers.get("message_update")({
      message: assistantMessage(),
      assistantMessageEvent: { type: "text_delta", delta: "hi" },
    });
    advance(180);
    const message = assistantMessage();
    const result = pi.handlers.get("message_end")({ message });
    assert.deepEqual(result.message.usage.modelCall, { durationMs: 260, firstTokenMs: 80 });
    assert.equal(result.message.usage.output, 20);
    assert.equal(result.message.content, message.content);
  });
});

test("tool-call deltas do not count as first token", () => {
  withClock(0, (advance) => {
    const pi = fakePi();
    createModelCallTimingExtension().factory(pi);
    pi.handlers.get("message_start")({ message: assistantMessage({ content: [] }) });
    advance(50);
    pi.handlers.get("message_update")({
      message: assistantMessage(),
      assistantMessageEvent: { type: "toolcall_delta", delta: "{}" },
    });
    advance(50);
    const result = pi.handlers.get("message_end")({ message: assistantMessage() });
    assert.deepEqual(result.message.usage.modelCall, { durationMs: 100 });
  });
});

test("a retry start resets timing and non-assistant messages are ignored", () => {
  withClock(0, (advance) => {
    const pi = fakePi();
    createModelCallTimingExtension().factory(pi);
    // No start seen: nothing to attach.
    assert.equal(pi.handlers.get("message_end")({ message: assistantMessage() }), undefined);
    pi.handlers.get("message_start")({ message: { role: "user", content: "hi" } });
    assert.equal(pi.handlers.get("message_end")({ message: { role: "user", content: "hi" } }), undefined);

    pi.handlers.get("message_start")({ message: assistantMessage({ content: [] }) });
    advance(500);
    // Retry attempt restarts the span; the earlier first token is discarded.
    pi.handlers.get("message_start")({ message: assistantMessage({ content: [] }) });
    advance(30);
    const result = pi.handlers.get("message_end")({ message: assistantMessage() });
    assert.deepEqual(result.message.usage.modelCall, { durationMs: 30 });
  });
});
