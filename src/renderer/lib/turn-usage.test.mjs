import { importTestBundle } from "#test-bundle";
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

const { summarizeTurnUsage, formatTurnUsage } = await importTestBundle("src/renderer/lib/turn-usage", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "turn-usage.ts")],
});

function usage(input, output, cacheRead, cost, modelCall) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
    ...(modelCall ? { modelCall } : {}),
  };
}

test("sums usage across all model calls and averages output over host-measured model time", () => {
  const messages = [
    { role: "user" },
    { role: "assistant", usage: usage(100, 50, 10, 0.1, { durationMs: 2_000, firstTokenMs: 300 }) },
    { role: "toolResult" },
    { role: "assistant", usage: usage(20, 150, 90, 0.02, { durationMs: 3_000 }) },
  ];
  const summary = summarizeTurnUsage(messages, 0, 3);
  // Only the host-measured call durations count (2s + 3s); however long the
  // tool between them ran is not in any span. 200 tokens / 5s -> 40 t/s.
  assert.deepEqual(summary, {
    input: 120,
    output: 200,
    cacheRead: 100,
    costTotal: 0.1 + 0.02,
    generationMs: 5_000,
    averageTps: 40,
  });
  assert.equal(formatTurnUsage(summary), "120 in · 200 out · 100 cache · $0.1200 · 40.0 t/s");
});

test("averages only over timed calls when the turn mixes timed and untimed calls", () => {
  const messages = [
    { role: "user" },
    { role: "assistant", usage: usage(0, 100, 0, 0, { durationMs: 1_000 }) },
    { role: "assistant", usage: usage(0, 100, 0, 0) },
  ];
  const summary = summarizeTurnUsage(messages, 0, 2);
  // Totals include both calls; the average pairs only the timed call's
  // output (100) with its measured second.
  assert.equal(summary.output, 200);
  assert.equal(summary.generationMs, 1_000);
  assert.equal(summary.averageTps, 100);
});

test("omits the speed segment entirely when no call in the turn was timed", () => {
  const messages = [{ role: "user" }, { role: "assistant", usage: usage(10, 30, 0, 0) }];
  const summary = summarizeTurnUsage(messages, 0, 1);
  assert.equal(summary.generationMs, null);
  assert.equal(summary.averageTps, null);
  assert.equal(formatTurnUsage(summary), "10 in · 30 out");
});

test("returns undefined without a preceding user message or any model-call usage", () => {
  const messages = [{ role: "assistant", usage: usage(1, 2, 3, 0.5, { durationMs: 100 }) }, { role: "toolResult" }];
  assert.equal(summarizeTurnUsage(messages, -1, 0), undefined);
  assert.equal(summarizeTurnUsage(messages, 0, 0), undefined);
  const noUsage = [{ role: "user" }, { role: "assistant" }];
  assert.equal(summarizeTurnUsage(noUsage, 0, 1), undefined);
});
