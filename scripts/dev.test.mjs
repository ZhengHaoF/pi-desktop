import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { waitForTsupWatchReady, waitForViteReady } from "./dev.mjs";

test("Vite readiness retries failures until an OK health response", async () => {
  let clock = 0;
  let calls = 0;
  await waitForViteReady("http://127.0.0.1:5714", {
    fetch: async () => {
      calls += 1;
      if (calls === 1) throw new Error("ECONNREFUSED");
      return { ok: calls === 3, status: 503 };
    },
    now: () => clock,
    sleep: async (delay) => {
      clock += delay;
    },
    timeoutMs: 1_000,
    intervalMs: 100,
  });
  assert.equal(calls, 3);
  assert.equal(clock, 200);
});

test("Vite readiness has a total timeout with the last failure", async () => {
  let clock = 0;
  await assert.rejects(
    waitForViteReady("http://127.0.0.1:5714", {
      fetch: async () => ({ ok: false, status: 503 }),
      now: () => clock,
      sleep: async (delay) => {
        clock += delay;
      },
      timeoutMs: 250,
      intervalMs: 100,
    }),
    /within 250ms \(last failure: HTTP 503\)/,
  );
  assert.equal(clock, 250);
});

test("tsup watch readiness waits for all sub-configs and forwards output", async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let stdout = "";
  let stderr = "";
  const ready = waitForTsupWatchReady(child, {
    expectedTargets: 3,
    timeoutMs: 1_000,
    stdout: { write: (chunk) => (stdout += chunk.toString("utf8")) },
    stderr: { write: (chunk) => (stderr += chunk.toString("utf8")) },
  });

  child.stderr.emit("data", Buffer.from("warn\n"));
  child.stdout.emit("data", Buffer.from('\u001b[34mCLI\u001b[0m Watching for changes in "src"\n'));
  child.stdout.emit("data", Buffer.from('CLI Watching for changes in "src"\n'));
  let resolved = false;
  ready.then(() => {
    resolved = true;
  });
  await Promise.resolve();
  assert.equal(resolved, false);

  child.stdout.emit("data", Buffer.from('CLI Watching for changes in "src"\n'));
  await ready;
  assert.equal(resolved, true);
  assert.equal(stderr, "warn\n");
  assert.match(stdout, /Watching for changes/);
});

test("tsup watch readiness rejects when child exits early", async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const ready = waitForTsupWatchReady(child, {
    expectedTargets: 3,
    timeoutMs: 1_000,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  child.emit("exit", 1, null);
  await assert.rejects(ready, /exited before ready \(code=1/);
});
