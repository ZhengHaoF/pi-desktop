import { importTestBundle } from "#test-bundle";
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

const {
  createStreamRateState,
  estimateStreamedTokens,
  estimateTextTokens,
  estimateTokens,
  estimateToolInputChars,
  getLiveTokenRate,
  resetStreamRate,
  setLiveTokenRate,
  subscribeLiveTokenRate,
  updateStreamRate,
} = await importTestBundle("src/renderer/lib/live-token-rate", {
  packages: "external",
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

test("text estimate weights CJK code points at one token and other text at four chars per token", () => {
  assert.equal(estimateTextTokens(""), 0);
  assert.equal(estimateTextTokens("abcd"), 1);
  assert.equal(estimateTextTokens("x".repeat(400)), 100);
  assert.equal(estimateTextTokens("你好世界"), 4);
  assert.equal(estimateTextTokens("こんにちは"), 5);
  assert.equal(estimateTextTokens("ab你好"), 3); // 2 * 0.25 + 2 * 1 = 2.5, rounded up
  assert.equal(estimateTextTokens("😀😀"), 1); // two code points at 0.25 each, rounded up
});

test("streamed estimate sums text, thinking, and tool-call inputs with one weighting", () => {
  const blocks = [
    { type: "thinking", thinking: "你好" }, // 2 tokens
    { type: "text", text: "abcd" }, // 1 token
    { type: "toolCall", input: "x".repeat(400) }, // 400 chars / 4 = 100 tokens
  ];
  assert.equal(estimateStreamedTokens(blocks), 103);
  assert.equal(estimateStreamedTokens([]), 0);
});

test("stream rate returns null until the window spans at least one second", () => {
  const state = createStreamRateState();
  assert.equal(updateStreamRate(state, 0, 100), null);
  assert.equal(updateStreamRate(state, 500, 150), null);
  // At t=1000 the span reaches exactly 1s: 100 tokens over 1s.
  assert.equal(updateStreamRate(state, 1000, 200), 100);
  assert.equal(updateStreamRate(state, 1500, 250), 100);
});

test("stream rate reflects only the last two seconds, not the cumulative total", () => {
  const state = createStreamRateState();
  updateStreamRate(state, 0, 0);
  updateStreamRate(state, 1000, 1000); // burst: 1000 t/s while it fills the window
  updateStreamRate(state, 1500, 1050);
  updateStreamRate(state, 2000, 1100);
  updateStreamRate(state, 2500, 1150);
  // The burst sample at t=1000 is still the window edge: (1200-1000)/2s.
  assert.equal(updateStreamRate(state, 3000, 1200), 100);
  // One tick later the burst ages out; the slow trickle remains.
  assert.equal(updateStreamRate(state, 3500, 1250), 100);
});

test("stream rate resets when the token count shrinks and hides when idle", () => {
  const state = createStreamRateState();
  updateStreamRate(state, 0, 100);
  assert.equal(updateStreamRate(state, 1000, 200), 100);
  // Content shrank (stream restarted): samples restart from the new baseline.
  assert.equal(updateStreamRate(state, 1500, 50), null);
  assert.equal(updateStreamRate(state, 2500, 150), 100);

  const idle = createStreamRateState();
  updateStreamRate(idle, 0, 100);
  updateStreamRate(idle, 1000, 100);
  assert.equal(updateStreamRate(idle, 2000, 100), null);
});

test("stream rate drops stale samples after a long sampling gap", () => {
  const state = createStreamRateState();
  updateStreamRate(state, 0, 0);
  updateStreamRate(state, 1000, 1000);
  // 5s gap: everything before the newest sample is stale; a single sample has no span.
  assert.equal(updateStreamRate(state, 6000, 1010), null);
  assert.equal(updateStreamRate(state, 7000, 1110), 100);
});

test("resetStreamRate clears the window", () => {
  const state = createStreamRateState();
  updateStreamRate(state, 0, 0);
  updateStreamRate(state, 1000, 100);
  resetStreamRate(state);
  assert.equal(updateStreamRate(state, 2000, 500), null);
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
