import assert from "node:assert/strict";
import test from "node:test";

import { BrowserAuthorizationCoordinator } from "./browser-authorization-coordinator.ts";

function fixture(options = {}) {
  let permission = options.permission ?? "ask";
  let nextId = 0;
  const requests = [];
  const resolved = [];
  const grants = [];
  const coordinator = new BrowserAuthorizationCoordinator({
    getDefaultPermission: () => permission,
    isRendererAvailable: () => options.rendererAvailable !== false,
    grant: (...args) => {
      options.grant?.(...args);
      grants.push(args);
    },
    emitRequest: (request) => requests.push(request),
    emitResolved: (...args) => resolved.push(args),
    createId: () => `request-${++nextId}`,
    timeoutMs: options.timeoutMs ?? 1_000,
    denyCooldownMs: options.denyCooldownMs ?? 1_000,
    maxDeniedCooldowns: options.maxDeniedCooldowns,
    responseGraceMs: options.responseGraceMs,
    now: options.now,
  });
  return {
    coordinator,
    requests,
    resolved,
    grants,
    setPermission(value) {
      permission = value;
    },
  };
}

test("global default policy grants without prompting and explicit deny fails closed", async () => {
  const allowed = fixture({ permission: "interact" });
  await allowed.coordinator.request("session", "local", "read");
  assert.equal(allowed.requests.length, 0);
  assert.deepEqual(allowed.grants[0], ["session", "read", "local", "persistent-policy"]);

  const denied = fixture({ permission: "deny" });
  await assert.rejects(denied.coordinator.request("session", "local", "read"), (error) => error.code === "USER_DENIED");
  assert.equal(denied.requests.length, 0);
});

test("same-tier requests coalesce and a session response grants both calls once", async () => {
  const value = fixture();
  const first = value.coordinator.request("session", "local", "read");
  const second = value.coordinator.request("session", "local", "read");
  assert.equal(value.requests.length, 1);
  value.coordinator.respond(value.requests[0].id, "allow-session");
  await Promise.all([first, second]);
  assert.equal(value.grants.length, 1);
  assert.equal(value.resolved[0][1], "allowed-session");
});

test("higher-tier requests queue behind the current dialog and stale responses are rejected", async () => {
  const value = fixture();
  const read = value.coordinator.request("session", "local", "read");
  const advanced = value.coordinator.request("session", "local", "advanced");
  assert.equal(value.requests.length, 1);
  const firstId = value.requests[0].id;
  value.coordinator.respond(firstId, "allow-session");
  await read;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(value.requests.length, 2);
  assert.throws(
    () => value.coordinator.respond(firstId, "allow-session"),
    (error) => error.code === "INVALID_BROWSER_REQUEST",
  );
  value.coordinator.respond(value.requests[1].id, "allow-session");
  await advanced;
  assert.equal(value.grants.at(-1)[1], "advanced");
});

test("authorization dialogs are globally serialized across sessions", async () => {
  const value = fixture();
  const first = value.coordinator.request("session-a", "local", "read");
  const second = value.coordinator.request("session-b", "channel", "read");
  assert.equal(value.requests.length, 1);
  assert.equal(value.requests[0].sessionId, "session-a");
  value.coordinator.respond(value.requests[0].id, "allow-session");
  await first;
  assert.equal(value.requests.length, 2);
  assert.equal(value.requests[1].sessionId, "session-b");
  value.coordinator.respond(value.requests[1].id, "allow-session");
  await second;
});

test("timeout and unavailable Renderer fail closed", async () => {
  const timed = fixture({ timeoutMs: 10 });
  await assert.rejects(
    timed.coordinator.request("session", "local", "read"),
    (error) => error.code === "AUTHORIZATION_TIMEOUT",
  );

  const unavailable = fixture({ rendererAvailable: false });
  await assert.rejects(
    unavailable.coordinator.request("session", "local", "read"),
    (error) => error.code === "CAPABILITY_DISABLED",
  );
  assert.equal(unavailable.requests.length, 0);
});

test("a prompt grant failure immediately clears pending state and advances the queue", async () => {
  let shouldFail = true;
  const failure = new Error("grant store unavailable");
  const value = fixture({
    grant: () => {
      if (shouldFail) throw failure;
    },
  });
  const first = value.coordinator.request("session-a", "local", "read");
  const second = value.coordinator.request("session-b", "local", "read");

  assert.throws(() => value.coordinator.respond(value.requests[0].id, "allow-session"), failure);
  await assert.rejects(first, failure);
  assert.equal(value.resolved[0][1], "denied");
  assert.deepEqual(
    value.coordinator.listPending().map(({ sessionId }) => sessionId),
    ["session-b"],
  );
  assert.equal(value.requests[1].sessionId, "session-b");

  shouldFail = false;
  value.coordinator.respond(value.requests[1].id, "allow-session");
  await second;
  assert.equal(value.coordinator.listPending().length, 0);
});

test("a default-policy grant failure propagates out of request without leaving pending state", async () => {
  const failure = new Error("policy grant failed");
  const value = fixture({
    permission: "interact",
    grant: () => {
      throw failure;
    },
  });
  // The default-policy grant runs synchronously inside request(): the throw
  // surfaces to the caller before any dialog or pending state exists.
  await assert.rejects(value.coordinator.request("session", "local", "read"), failure);
  await assert.rejects(value.coordinator.request("session", "local", "read"), failure);
  assert.equal(value.resolved.length, 0);
  assert.equal(value.coordinator.listPending().length, 0);
});

test("denial cooldowns expire on read, clear with sessions, and remain bounded", async () => {
  let now = 100;
  const value = fixture({ now: () => now, denyCooldownMs: 50, maxDeniedCooldowns: 2 });

  for (const sessionId of ["session-a", "session-b", "session-c"]) {
    const pending = value.coordinator.request(sessionId, "local", "read");
    value.coordinator.respond(value.requests.at(-1).id, "deny");
    await assert.rejects(pending, (error) => error.code === "USER_DENIED");
  }
  assert.deepEqual([...value.coordinator.deniedUntil.keys()], ["session-b", "session-c"]);

  value.coordinator.cancelSession("session-b");
  assert.deepEqual([...value.coordinator.deniedUntil.keys()], ["session-c"]);

  now += 50;
  const retried = value.coordinator.request("session-c", "local", "read");
  assert.equal(value.coordinator.deniedUntil.has("session-c"), false);
  value.coordinator.cancelSession("session-c");
  await assert.rejects(retried, (error) => error.code === "CAPABILITY_DISABLED");
});

test("a decision for a request that just passed expiry resolves the waiting caller", async () => {
  let clock = 1_000;
  const value = fixture({ now: () => clock, timeoutMs: 60_000 });
  const pending = value.coordinator.request("session", "local", "advanced");
  clock += 60_500; // past expiresAt, timer not fired yet (real timer is 60s)
  value.coordinator.respond(value.requests[0].id, "allow-session");
  await pending;
  assert.deepEqual(value.grants[0], ["session", "advanced", "local", "user-prompt"]);
  assert.equal(value.resolved[0][1], "allowed-session");
});

test("a decision arriving after the timeout is honored inside the grace window", async () => {
  const value = fixture({ timeoutMs: 10 });
  await assert.rejects(
    value.coordinator.request("session", "local", "advanced"),
    (error) => error.code === "AUTHORIZATION_TIMEOUT",
  );
  // The user clicks 允许 right after the timeout: the grant must persist so the
  // agent's next attempt passes the lease check without a second dialog.
  value.coordinator.respond(value.requests[0].id, "allow-session");
  assert.deepEqual(value.grants[0], ["session", "advanced", "local", "user-prompt"]);
  assert.equal(value.resolved.at(-1)[1], "allowed-session");
});

test("a late decision beyond the grace window is rejected as stale", async () => {
  let clock = 1_000;
  const value = fixture({ now: () => clock, timeoutMs: 10, responseGraceMs: 1_000 });
  await assert.rejects(
    value.coordinator.request("session", "local", "advanced"),
    (error) => error.code === "AUTHORIZATION_TIMEOUT",
  );
  clock += 5_000;
  assert.throws(
    () => value.coordinator.respond(value.requests[0].id, "allow-session"),
    (error) => error.code === "INVALID_BROWSER_REQUEST",
  );
  assert.equal(value.grants.length, 0);
});

test("a late deny inside the grace window records the denial cooldown", async () => {
  const value = fixture({ timeoutMs: 10 });
  await assert.rejects(
    value.coordinator.request("session", "local", "read"),
    (error) => error.code === "AUTHORIZATION_TIMEOUT",
  );
  value.coordinator.respond(value.requests[0].id, "deny");
  await assert.rejects(
    value.coordinator.request("session", "local", "read"),
    (error) => error.code === "USER_DENIED" && /recently denied/.test(error.message),
  );
});

test("auto and full-trust auto-grant local sessions while keeping channel sessions prompted", async () => {
  const auto = fixture({ permission: "auto" });
  await auto.coordinator.request("s1", "local", "read");
  assert.equal(auto.requests.length, 0);
  assert.deepEqual(auto.grants[0], ["s1", "interact", "local", "persistent-policy"]);

  const channelAuto = auto.coordinator.request("s2", "channel", "read");
  assert.equal(auto.requests.length, 1);
  auto.coordinator.respond(auto.requests[0].id, "allow-session");
  await channelAuto;

  const fullTrust = fixture({ permission: "full-trust" });
  await fullTrust.coordinator.request("s3", "local", "advanced");
  assert.equal(fullTrust.requests.length, 0);
  assert.deepEqual(fullTrust.grants[0], ["s3", "advanced", "local", "persistent-policy"]);

  const channelFullTrust = fullTrust.coordinator.request("s4", "channel", "advanced");
  assert.equal(fullTrust.requests.length, 1);
  fullTrust.coordinator.respond(fullTrust.requests[0].id, "allow-session");
  await channelFullTrust;
});

test("recheckPolicy resolves pending prompts when persistent settings are updated", async () => {
  const value = fixture({ permission: "ask" });
  const pending = value.coordinator.request("s1", "local", "advanced", "browser.executeJavaScript");
  assert.equal(value.requests.length, 1);
  assert.equal(value.requests[0].targetMethod, "browser.executeJavaScript");

  // Switching to auto only covers read/interact, so advanced remains pending.
  value.setPermission("auto");
  value.coordinator.recheckPolicy();
  assert.equal(value.coordinator.listPending().length, 1);

  // Switching to full-trust immediately resolves the pending advanced request.
  value.setPermission("full-trust");
  value.coordinator.recheckPolicy();
  await pending;
  assert.equal(value.coordinator.listPending().length, 0);
  assert.deepEqual(value.grants[0], ["s1", "advanced", "local", "persistent-policy"]);
  assert.equal(value.resolved[0][1], "persistent-policy");
});
