import { importTestBundle } from "#test-bundle";
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

const {
  estimateTokens,
  estimateToolInputChars,
  estimateVisibleOutputTokens,
  liveTokenRate,
  getLiveTokenRate,
  setLiveTokenRate,
  subscribeLiveTokenRate,
} = await importTestBundle("src/renderer/lib/live-token-rate", {
  entryPoints: [path.join(import.meta.dirname, "live-token-rate.ts")],
});

test("estimateTokens divides characters by four", () => {
  assert.equal(estimateTokens(400), 100);
  assert.equal(estimateTokens(0), 0);
});

test("estimateToolInputChars approximates JSON length without serializing", () => {
  const input = { path: "src/app.ts", content: "x".repeat(100_000) };
  const estimate = estimateToolInputChars(input);
  const actual = JSON.stringify(input).length;
  assert.ok(Math.abs(estimate - actual) <= 8, `estimate ${estimate} vs JSON ${actual}`);
});

test("estimateToolInputChars walks nested structures and primitives", () => {
  const input = { edits: [{ old: "a", new: "bb" }], count: 12, dryRun: true, note: null };
  const estimate = estimateToolInputChars(input);
  const actual = JSON.stringify(input).length;
  assert.ok(Math.abs(estimate - actual) <= 8, `estimate ${estimate} vs JSON ${actual}`);
  assert.equal(estimateToolInputChars("abc"), 3);
  assert.equal(estimateToolInputChars(null), 4);
  assert.equal(estimateToolInputChars(undefined), 4);
  assert.equal(estimateToolInputChars({}), 2);
  assert.equal(estimateToolInputChars([]), 2);
});

test("visible estimate counts text and thinking code points, not tool calls", () => {
  const message = {
    content: [
      { type: "thinking", thinking: "12345678" },
      { type: "text", text: "abcd" },
      { type: "toolCall", input: { command: "x".repeat(400) } },
    ],
  };
  // 12 code points / 4 = 3 tokens; the tool-call payload is excluded.
  assert.equal(estimateVisibleOutputTokens(message), 3);
  assert.equal(estimateVisibleOutputTokens({ content: [] }), 0);
});

test("live rate is cumulative over host-measured streaming time", () => {
  const message = {
    providerWaitMs: 240,
    modelStreamDurationMs: 1_000,
    streamSegmentStartedAtMs: 9_000,
    usage: { output: 120 },
    content: [{ type: "text", text: "ignored when usage is reported" }],
  };
  // Stream time: 1s completed + (10s - 9s) current segment = 2s; 120/2 = 60 t/s.
  assert.deepEqual(liveTokenRate(message, 10_000), {
    ttftMs: 240,
    tps: 60,
    estimated: false,
    outputTokens: 120,
  });
});

test("live rate falls back to the visible estimate and flags it", () => {
  const message = {
    modelStreamDurationMs: 2_000,
    usage: { output: 0 },
    content: [{ type: "text", text: "x".repeat(400) }],
  };
  const rate = liveTokenRate(message, 99_000);
  assert.equal(rate.tps, 50);
  assert.equal(rate.estimated, true);
  assert.equal(rate.ttftMs, undefined);
});

test("no measured stream time or no output yields no live rate", () => {
  assert.equal(liveTokenRate({ usage: { output: 10 }, content: [] }, 1_000), undefined);
  assert.equal(liveTokenRate({ streamSegmentStartedAtMs: 0, usage: { output: 0 }, content: [] }, 1_000), undefined);
});

test("live token rate mirror notifies subscribers on change only", () => {
  const seen = [];
  const unsubscribe = subscribeLiveTokenRate(() => seen.push(getLiveTokenRate()));
  try {
    assert.equal(getLiveTokenRate(), null);
    setLiveTokenRate(42.5);
    assert.equal(getLiveTokenRate(), 42.5);
    setLiveTokenRate(42.5);
    setLiveTokenRate(null);
    assert.equal(getLiveTokenRate(), null);
    assert.deepEqual(seen, [42.5, null]);
  } finally {
    unsubscribe();
  }
  setLiveTokenRate(7);
  assert.deepEqual(seen, [42.5, null]);
  setLiveTokenRate(null);
});
