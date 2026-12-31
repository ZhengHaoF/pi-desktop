import assert from "node:assert/strict";
import test from "node:test";
import { validateDesktopUiStatePatch } from "./ui-state-patch.ts";

test("renderer UI state accepts only complete, known appearance preferences", () => {
  assert.deepEqual(
    validateDesktopUiStatePatch({
      backgroundMode: false,
      managedProcessesEnabled: true,
      computerUse: { version: 1, enabled: true, mode: "ask" },
      chatAppearance: { fontSize: "extra-large", layout: "wide" },
    }),
    {
      backgroundMode: false,
      managedProcessesEnabled: true,
      computerUse: { version: 1, enabled: true, mode: "ask" },
      chatAppearance: { fontSize: "extra-large", layout: "wide" },
    },
  );

  for (const assistantWidth of ["comfortable", "full"]) {
    const chatAppearance = { fontSize: "standard", layout: "wide", assistantWidth };
    assert.deepEqual(validateDesktopUiStatePatch({ chatAppearance }), { chatAppearance });
  }

  for (const chatAppearance of [
    { fontSize: "large" },
    { layout: "wide" },
    { fontSize: "large", layout: "full" },
    { fontSize: "future", layout: "full" },
    { fontSize: "standard", layout: "wide", assistantWidth: "max" },
    { fontSize: "standard", layout: "wide", assistantWidth: null },
    null,
  ]) {
    assert.throws(() => validateDesktopUiStatePatch({ chatAppearance }), /Invalid chat appearance/);
  }
});

test("renderer UI state rejects unknown fields and malformed background mode", () => {
  assert.throws(() => validateDesktopUiStatePatch(null), /Invalid UI state patch/);
  assert.throws(() => validateDesktopUiStatePatch({ window: {} }), /Unsupported UI state field/);
  assert.throws(() => validateDesktopUiStatePatch({ backgroundMode: "yes" }), /must be a boolean/);
  assert.throws(() => validateDesktopUiStatePatch({ managedProcessesEnabled: "yes" }), /must be a boolean/);
  assert.throws(
    () => validateDesktopUiStatePatch({ computerUse: { version: 1, enabled: "yes", mode: "ask" } }),
    /must be a boolean/,
  );
  assert.throws(
    () => validateDesktopUiStatePatch({ computerUse: { version: 1, enabled: true, mode: "full" } }),
    /control mode/,
  );
});

test("language preference permits only supported locales across the IPC boundary", () => {
  for (const language of ["en-US", "zh-CN", "zh-TW"]) {
    assert.deepEqual(validateDesktopUiStatePatch({ language }), { language });
  }
  for (const language of [null, undefined, {}, "zh-HK", "", 42]) {
    assert.throws(() => validateDesktopUiStatePatch({ language }), /Invalid app language/);
  }
});

test("the Herdr notification level is limited to known values", () => {
  for (const level of ["off", "blocked", "all"]) {
    assert.deepEqual(validateDesktopUiStatePatch({ herdrNotifications: level }), { herdrNotifications: level });
  }
  for (const level of ["", "on", true, null]) {
    assert.throws(() => validateDesktopUiStatePatch({ herdrNotifications: level }), /Herdr notification/);
  }
});

test("session list mode permits only the independent and aggregated modes", () => {
  for (const sessionListMode of ["independent", "aggregated"]) {
    assert.deepEqual(validateDesktopUiStatePatch({ sessionListMode }), { sessionListMode });
  }
  for (const sessionListMode of [null, undefined, {}, "", "grouped", 42]) {
    assert.throws(() => validateDesktopUiStatePatch({ sessionListMode }), /Invalid session list mode/);
  }
});

test("remote control accepts official mode and strips the account device token", () => {
  const official = {
    enabled: true,
    relayUrl: "wss://relay.infocloud.top/ws",
    mode: "official",
    hostId: "host-1",
    accountApiUrl: "https://relay.infocloud.top",
    accountUserId: "user-1",
    accountEmail: "user@example.com",
    accountDeviceToken: "device-secret",
  };
  assert.deepEqual(validateDesktopUiStatePatch({ remoteControl: official }), {
    remoteControl: {
      enabled: true,
      relayUrl: "wss://relay.infocloud.top/ws",
      mode: "official",
      hostId: "host-1",
      accountApiUrl: "https://relay.infocloud.top",
      accountUserId: "user-1",
      accountEmail: "user@example.com",
    },
  });
  assert.throws(
    () => validateDesktopUiStatePatch({ remoteControl: { ...official, mode: "cloud" } }),
    /Invalid remote control settings/,
  );
  assert.throws(
    () => validateDesktopUiStatePatch({ remoteControl: { ...official, accountApiUrl: "ftp://relay" } }),
    /Invalid remote control settings/,
  );
});
