import assert from "node:assert/strict";
import test from "node:test";

import { BrowserResumeCoordinator } from "./browser-resume-coordinator.ts";

function harness(overrides = {}) {
  const requests = [];
  const resolved = [];
  let sequence = 0;
  const coordinator = new BrowserResumeCoordinator({
    isRendererAvailable: () => true,
    emitRequest: (request) => requests.push(request),
    emitResolved: (...args) => resolved.push(args),
    now: () => 1_000,
    createId: () => `resume-${++sequence}`,
    timeoutMs: 1_000,
    ...overrides,
  });
  return { coordinator, requests, resolved };
}

test("Browser resume resolves only from an explicit user decision", async () => {
  const { coordinator, requests, resolved } = harness();
  const allowed = coordinator.request("session-a", "local");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].sessionId, "session-a");
  coordinator.respond(requests[0].id, true);
  assert.equal(await allowed, true);
  assert.deepEqual(resolved.at(-1), [requests[0].id, "session-a", "allowed"]);

  const denied = coordinator.request("session-b", "local");
  coordinator.respond(requests[1].id, false);
  assert.equal(await denied, false);
  assert.deepEqual(resolved.at(-1), [requests[1].id, "session-b", "denied"]);
});

test("Browser resume deduplicates per session and queues one dialog at a time", async () => {
  const { coordinator, requests } = harness();
  const first = coordinator.request("session-a", "local");
  assert.strictEqual(coordinator.request("session-a", "local"), first);
  const second = coordinator.request("session-b", "local");
  assert.equal(requests.length, 1);

  coordinator.respond(requests[0].id, true);
  assert.equal(await first, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].sessionId, "session-b");
  coordinator.respond(requests[1].id, false);
  assert.equal(await second, false);
});

test("Browser resume times out and cancels as denied", async () => {
  const timed = harness({ timeoutMs: 5 });
  const timeout = timed.coordinator.request("session-a", "local");
  assert.equal(await timeout, false);
  assert.deepEqual(timed.resolved.at(-1), [timed.requests[0].id, "session-a", "timeout"]);

  const cancelled = harness();
  const pending = cancelled.coordinator.request("session-b", "local");
  cancelled.coordinator.cancelSession("session-b");
  assert.equal(await pending, false);
  assert.deepEqual(cancelled.resolved.at(-1), [cancelled.requests[0].id, "session-b", "cancelled"]);
});

test("Browser resume fails closed when the local UI is unavailable", async () => {
  const { coordinator, requests } = harness({ isRendererAvailable: () => false });
  assert.equal(await coordinator.request("session-a", "local"), false);
  assert.equal(requests.length, 0);
});
