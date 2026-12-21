import assert from "node:assert/strict";
import test from "node:test";
import { LiveStreamTimingTracker } from "./live-stream-timing.ts";

const assistant = { role: "assistant" };

test("measures wait from turn_start to message_start and tracks the open segment", () => {
  const tracker = new LiveStreamTimingTracker();
  assert.equal(tracker.observe({ type: "turn_start" }, 1_000), undefined);
  assert.deepEqual(tracker.observe({ type: "message_start", message: assistant }, 1_240), {
    providerWaitMs: 240,
    streamSegmentStartedAtMs: 1_240,
  });
  // Updates keep reporting the same completed-segment total (none yet) and segment start.
  assert.deepEqual(tracker.observe({ type: "message_update", message: assistant }, 2_000), {
    providerWaitMs: 240,
    streamSegmentStartedAtMs: 1_240,
  });
  // End folds the segment: 1240 -> 3240 = 2000ms of streaming.
  assert.deepEqual(tracker.observe({ type: "message_end", message: assistant }, 3_240), {
    providerWaitMs: 240,
    modelStreamDurationMs: 2_000,
  });
});

test("a retry message_start folds the previous segment and accumulates wait", () => {
  const tracker = new LiveStreamTimingTracker();
  tracker.observe({ type: "turn_start" }, 0);
  tracker.observe({ type: "message_start", message: assistant }, 100);
  // Attempt dies / retries without an end: next message_start folds 100->600.
  const retry = tracker.observe({ type: "message_start", message: assistant }, 600);
  assert.equal(retry.providerWaitMs, 100);
  assert.equal(retry.modelStreamDurationMs, 500);
  assert.equal(retry.streamSegmentStartedAtMs, 600);
  const end = tracker.observe({ type: "message_end", message: assistant }, 1_600);
  assert.equal(end.providerWaitMs, 100);
  assert.equal(end.modelStreamDurationMs, 1_500);
});

test("turn_start after a finished message resets accumulators for the next call", () => {
  const tracker = new LiveStreamTimingTracker();
  tracker.observe({ type: "turn_start" }, 0);
  tracker.observe({ type: "message_start", message: assistant }, 100);
  tracker.observe({ type: "message_end", message: assistant }, 1_100);
  tracker.observe({ type: "turn_start" }, 5_000);
  const next = tracker.observe({ type: "message_start", message: assistant }, 5_300);
  assert.deepEqual(next, { providerWaitMs: 300, streamSegmentStartedAtMs: 5_300 });
});

test("non-assistant messages and missing anchors produce no fields", () => {
  const tracker = new LiveStreamTimingTracker();
  assert.equal(tracker.observe({ type: "message_start", message: { role: "user" } }, 100), undefined);
  assert.equal(tracker.observe({ type: "message_update", message: assistant }, 200), undefined);
  // Stream starts without a preceding turn_start: streaming is tracked, wait is not.
  assert.deepEqual(tracker.observe({ type: "message_start", message: assistant }, 300), {
    streamSegmentStartedAtMs: 300,
  });
});

test("agent settlement resets all timing state", () => {
  const tracker = new LiveStreamTimingTracker();
  tracker.observe({ type: "turn_start" }, 0);
  tracker.observe({ type: "message_start", message: assistant }, 100);
  tracker.observe({ type: "agent_end" }, 1_000);
  assert.equal(tracker.observe({ type: "message_update", message: assistant }, 1_100), undefined);
});
