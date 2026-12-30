import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

const { createChunkCache } = await importTestBundle("src/renderer/lib/chunk-cache", {
  packages: "external",
  stdin: {
    contents: 'export { createChunkCache } from "./chunk-cache.ts";',
    resolveDir: import.meta.dirname,
    sourcefile: "chunk-cache-test-entry.ts",
    loader: "ts",
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
});

test("a failed attempt is retried and the later success reaches peek", async () => {
  let attempts = 0;
  const cache = createChunkCache(() => {
    attempts += 1;
    if (attempts === 1) return Promise.reject(new Error("chunk fetch failed"));
    return Promise.resolve({ name: "panel" });
  });

  await assert.rejects(cache.load(), /chunk fetch failed/);
  assert.equal(cache.peek(), null, "a rejection must not be cached");

  assert.deepEqual(await cache.load(), { name: "panel" });
  assert.deepEqual(cache.peek(), { name: "panel" });
  assert.equal(attempts, 2);
});

test("concurrent callers share one in-flight attempt", async () => {
  let attempts = 0;
  const cache = createChunkCache(async () => {
    attempts += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { id: attempts };
  });

  const [first, second] = await Promise.all([cache.load(), cache.load()]);
  assert.equal(attempts, 1);
  assert.deepEqual(first, { id: 1 });
  assert.deepEqual(second, { id: 1 });
  assert.deepEqual(cache.peek(), { id: 1 });
});

test("concurrent callers of a failing attempt share the rejection and can retry", async () => {
  let attempts = 0;
  const cache = createChunkCache(() => {
    attempts += 1;
    return attempts === 1 ? Promise.reject(new Error("boom")) : Promise.resolve({ ok: true });
  });

  const results = await Promise.allSettled([cache.load(), cache.load()]);
  assert.deepEqual(
    results.map((entry) => entry.status),
    ["rejected", "rejected"],
  );
  assert.equal(attempts, 1, "the failing attempt must not fan out into reloads");

  assert.deepEqual(await cache.load(), { ok: true });
  assert.deepEqual(cache.peek(), { ok: true });
});
