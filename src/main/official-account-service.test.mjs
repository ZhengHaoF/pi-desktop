/**
 * Official account service: HTTP contract handling, vault-backed sessions, and
 * same-account host auto-linking into peer-plane.json. No network, no Electron.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_OFFICIAL_ACCOUNT_URL,
  OFFICIAL_ACCOUNT_VAULT_KEY,
  OfficialAccountService,
  normalizeAccountApiUrl,
  toOfficialWsUrl,
} from "./official-account-service.ts";
import { PEER_PLANE_FILE, loadPeerPlaneConfig } from "./peer-plane-config.ts";

const HOST_KEY = Buffer.alloc(32, 5).toString("base64url");
const OTHER_HOST_KEY = Buffer.alloc(32, 6).toString("base64url");
const MANUAL_KEY = Buffer.alloc(32, 7).toString("base64url");

function jsonResponse(status, body) {
  return { status, text: async () => JSON.stringify(body) };
}

function fakeVault(initial = {}) {
  const entries = new Map(Object.entries(initial));
  return {
    entries,
    get: (key) => entries.get(key) ?? null,
    set: (key, value) => entries.set(key, value),
    delete: (key) => entries.delete(key),
  };
}

function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = (init.method ?? "GET").toUpperCase();
    const call = {
      url,
      path: parsed.pathname,
      method,
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const handler = routes[`${method} ${parsed.pathname}`] ?? routes[`* ${parsed.pathname}`];
    if (!handler) return jsonResponse(404, { error: { code: "not_found", message: "no route" } });
    return handler(call, calls);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function tempDataDir(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-official-account-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeManualPeer(directory) {
  writeFileSync(
    path.join(directory, PEER_PLANE_FILE),
    JSON.stringify({
      peers: [
        { hostId: "host-manual", e2eePublicKey: MANUAL_KEY, label: "OFFICE", source: "manual" },
        {
          hostId: "host-old-account",
          e2eePublicKey: OTHER_HOST_KEY,
          source: "account",
          policy: { allow: { shell: true } },
        },
      ],
      roots: ["/srv/app"],
      allow: { write: false, shell: true },
      requireApproval: { write: true, shell: false },
    }),
  );
}

function makeService(t, options = {}) {
  const vault = options.vault ?? fakeVault();
  const fetchImpl = options.fetch ?? fakeFetch({});
  const directory = options.directory ?? tempDataDir(t);
  const states = [];
  const peerPushes = [];
  const service = new OfficialAccountService({
    vault,
    dataDir: directory,
    getHostInfo: () => ({ hostId: "host-self", label: "WORKSTATION", e2eePublicKey: HOST_KEY }),
    getConfiguredApiUrl: () => "https://relay.infocloud.top",
    onStateChanged: (state) => states.push(state),
    onPeersUpdated: () => peerPushes.push(Date.now()),
    fetch: fetchImpl,
    log: () => undefined,
    ...options.serviceOptions,
  });
  return { service, vault, fetch: fetchImpl, directory, states, peerPushes };
}

const loginResponse = {
  user: { id: "user-1", email: "user@example.com", emailVerified: true, createdAt: 1 },
  accessToken: "access-1",
  accessTokenExpiresAt: Date.now() + 60_000,
  refreshToken: "refresh-1",
  deviceToken: "device-1",
  devices: [
    { deviceId: "host-self", role: "host", label: "WORKSTATION", online: true, createdAt: 1, e2eePublicKey: HOST_KEY },
    { deviceId: "host-other", role: "host", label: "HOME", online: true, createdAt: 2, e2eePublicKey: OTHER_HOST_KEY },
    { deviceId: "host-keyless", role: "host", label: "NO-KEY", online: false, createdAt: 3 },
    { deviceId: "phone-1", role: "device", label: "PHONE", online: true, createdAt: 4 },
  ],
};

test("official URL helpers derive the relay endpoint", () => {
  assert.equal(DEFAULT_OFFICIAL_ACCOUNT_URL.length > 0, true);
  assert.equal(toOfficialWsUrl("https://relay.example.com"), "wss://relay.example.com/ws");
  assert.equal(toOfficialWsUrl("http://127.0.0.1:8788"), "ws://127.0.0.1:8788/ws");
  assert.equal(toOfficialWsUrl("https://relay.example.com/"), "wss://relay.example.com/ws");
  assert.equal(toOfficialWsUrl("https://relay.example.com/ws"), "wss://relay.example.com/ws");
  assert.equal(normalizeAccountApiUrl("https://relay.example.com///"), "https://relay.example.com");
  assert.equal(normalizeAccountApiUrl(undefined), DEFAULT_OFFICIAL_ACCOUNT_URL);
});

test("register reports needs_verification without storing a session", async (t) => {
  const fetchImpl = fakeFetch({
    "POST /v1/auth/register": () =>
      jsonResponse(201, {
        ok: true,
        user: { id: "user-1", email: "user@example.com", emailVerified: false, createdAt: 1 },
        verificationRequired: true,
      }),
  });
  const { service, vault, states } = makeService(t, { fetch: fetchImpl });
  const result = await service.register({ email: "User@Example.com", password: "super-secret" });

  assert.equal(result.ok, true);
  assert.equal(result.state.status, "needs_verification");
  assert.equal(result.state.pendingEmail, "user@example.com");
  assert.equal(vault.entries.has(OFFICIAL_ACCOUNT_VAULT_KEY), false);
  assert.equal(fetchImpl.calls[0].body.email, "user@example.com");
  assert.equal(states.at(-1)?.status, "needs_verification");
});

test("login surfaces email_not_verified and keeps the account logged out", async (t) => {
  const fetchImpl = fakeFetch({
    "POST /v1/auth/login": () =>
      jsonResponse(403, { error: { code: "email_not_verified", message: "Verify your email first" } }),
  });
  const { service, vault } = makeService(t, { fetch: fetchImpl });
  const result = await service.login({ email: "user@example.com", password: "super-secret" });

  assert.equal(result.ok, false);
  assert.equal(result.code, "email_not_verified");
  assert.equal(result.state.status, "needs_verification");
  assert.equal(result.state.pendingEmail, "user@example.com");
  assert.equal(vault.entries.has(OFFICIAL_ACCOUNT_VAULT_KEY), false);
});

test("login stores tokens in the vault and auto-links same-account host peers", async (t) => {
  const directory = tempDataDir(t);
  writeManualPeer(directory);
  const fetchImpl = fakeFetch({ "POST /v1/auth/login": () => jsonResponse(200, loginResponse) });
  const { service, vault, peerPushes } = makeService(t, { fetch: fetchImpl, directory });

  const result = await service.login({
    email: "user@example.com",
    password: "super-secret",
    apiUrl: "https://relay.example.com/",
  });

  assert.equal(result.ok, true);
  assert.equal(result.state.status, "logged_in");
  assert.equal(result.state.apiUrl, "https://relay.example.com");
  assert.equal(result.state.user?.id, "user-1");
  assert.deepEqual(
    result.state.devices.map((device) => [device.deviceId, device.isCurrentDevice]),
    [
      ["host-self", true],
      ["host-other", undefined],
      ["host-keyless", undefined],
      ["phone-1", undefined],
    ],
  );

  const stored = vault.entries.get(OFFICIAL_ACCOUNT_VAULT_KEY);
  assert.equal(stored.accessToken, "access-1");
  assert.equal(stored.refreshToken, "refresh-1");
  assert.equal(stored.deviceToken, "device-1");
  assert.equal(service.getDeviceToken(), "device-1");

  // Hello payload uses the contract field names.
  const loginCall = fetchImpl.calls[0];
  assert.deepEqual(loginCall.body, {
    email: "user@example.com",
    password: "super-secret",
    deviceId: "host-self",
    role: "host",
    label: "WORKSTATION",
    e2eePub: HOST_KEY,
  });

  // Same-account hosts with a key are synced; the manual pin is untouched.
  const config = loadPeerPlaneConfig(directory);
  assert.deepEqual(
    config?.peers.map((peer) => [peer.hostId, peer.label, peer.source]),
    [
      ["host-manual", "OFFICE", "manual"],
      ["host-other", "HOME", "account"],
    ],
  );
  assert.equal(config?.peers[0]?.e2eePublicKey, MANUAL_KEY);
  assert.deepEqual(config?.roots, ["/srv/app"]);
  assert.deepEqual(config?.allow, { write: false, shell: true });
  assert.equal(peerPushes.length, 1);
});

test("a 401 on an authenticated call refreshes tokens and retries once", async (t) => {
  let devicesCalls = 0;
  const fetchImpl = fakeFetch({
    "POST /v1/auth/login": () => jsonResponse(200, loginResponse),
    "GET /v1/devices": () => {
      devicesCalls += 1;
      if (devicesCalls === 1) return jsonResponse(401, { error: { code: "invalid_access_token", message: "expired" } });
      return jsonResponse(200, { devices: loginResponse.devices });
    },
    "POST /v1/auth/refresh": () =>
      jsonResponse(200, {
        accessToken: "access-2",
        accessTokenExpiresAt: Date.now() + 60_000,
        refreshToken: "refresh-2",
        user: loginResponse.user,
      }),
  });
  const { service, vault } = makeService(t, { fetch: fetchImpl });
  await service.login({ email: "user@example.com", password: "super-secret" });
  assert.equal(vault.entries.get(OFFICIAL_ACCOUNT_VAULT_KEY).deviceToken, "device-1");

  const refreshed = await service.refreshDevices();
  assert.equal(refreshed.ok, true);
  assert.equal(devicesCalls, 2);
  assert.equal(vault.entries.get(OFFICIAL_ACCOUNT_VAULT_KEY).accessToken, "access-2");
  assert.equal(vault.entries.get(OFFICIAL_ACCOUNT_VAULT_KEY).refreshToken, "refresh-2");
  const retry = fetchImpl.calls.filter((call) => call.path === "/v1/devices").at(-1);
  assert.equal(retry.headers.authorization, "Bearer access-2");
});

test("logout clears the vault and drops account peers while keeping manual ones", async (t) => {
  const directory = tempDataDir(t);
  writeManualPeer(directory);
  const fetchImpl = fakeFetch({
    "POST /v1/auth/login": () => jsonResponse(200, loginResponse),
    "POST /v1/auth/logout": () => jsonResponse(200, { ok: true }),
  });
  const { service, vault } = makeService(t, { fetch: fetchImpl, directory });
  await service.login({ email: "user@example.com", password: "super-secret" });
  const result = await service.logout();

  assert.equal(result.ok, true);
  assert.equal(result.state.status, "logged_out");
  assert.equal(vault.entries.has(OFFICIAL_ACCOUNT_VAULT_KEY), false);
  assert.deepEqual(
    loadPeerPlaneConfig(directory)?.peers.map((peer) => peer.hostId),
    ["host-manual"],
  );
  const logoutCall = fetchImpl.calls.find((call) => call.path === "/v1/auth/logout");
  assert.equal(logoutCall.headers.authorization, "Bearer access-1");
});

test("terminal account auth revocation logs out locally and stops using the token", async (t) => {
  const directory = tempDataDir(t);
  writeManualPeer(directory);
  const { service, vault, states } = makeService(t, {
    fetch: fakeFetch({ "POST /v1/auth/login": () => jsonResponse(200, loginResponse) }),
    directory,
  });
  await service.login({ email: "user@example.com", password: "super-secret" });

  await service.handleAuthRevoked("device revoked");

  assert.equal(service.isLoggedIn(), false);
  assert.equal(service.getDeviceToken(), undefined);
  assert.equal(vault.entries.has(OFFICIAL_ACCOUNT_VAULT_KEY), false);
  assert.deepEqual(
    loadPeerPlaneConfig(directory)?.peers.map((peer) => peer.hostId),
    ["host-manual"],
  );
  assert.equal(states.at(-1)?.status, "error");
  assert.equal(states.at(-1)?.lastError, "device revoked");
});

test("account.devices.changed refreshes the device list and peer plane", async (t) => {
  const directory = tempDataDir(t);
  const { service } = makeService(t, {
    fetch: fakeFetch({ "POST /v1/auth/login": () => jsonResponse(200, loginResponse) }),
    directory,
  });
  await service.login({ email: "user@example.com", password: "super-secret" });

  await service.handleDevicesChanged([
    { deviceId: "host-self", role: "host", online: true, createdAt: 1, e2eePublicKey: HOST_KEY },
    { deviceId: "host-new", role: "host", label: "NEW", online: true, createdAt: 9, e2eePublicKey: OTHER_HOST_KEY },
  ]);

  const state = service.getState();
  assert.deepEqual(
    state.devices.map((device) => device.deviceId),
    ["host-self", "host-new"],
  );
  assert.deepEqual(
    loadPeerPlaneConfig(directory)?.peers.map((peer) => peer.hostId),
    ["host-new"],
  );
});

test("removing a device deletes it server-side and refreshes the list", async (t) => {
  let devicesCalls = 0;
  const fetchImpl = fakeFetch({
    "POST /v1/auth/login": () => jsonResponse(200, loginResponse),
    "DELETE /v1/devices/host-other": () => jsonResponse(200, { ok: true, revoked: true }),
    "GET /v1/devices": () => {
      devicesCalls += 1;
      return jsonResponse(200, { devices: [loginResponse.devices[0]] });
    },
  });
  const { service } = makeService(t, { fetch: fetchImpl });
  await service.login({ email: "user@example.com", password: "super-secret" });

  const result = await service.removeDevice("host-other");
  assert.equal(result.ok, true);
  assert.equal(devicesCalls, 1);
  assert.deepEqual(
    result.state.devices.map((device) => device.deviceId),
    ["host-self"],
  );
  assert.equal(
    fetchImpl.calls.some((call) => call.method === "DELETE"),
    true,
  );
});

test("deleting the account clears local state after server confirmation", async (t) => {
  const fetchImpl = fakeFetch({
    "POST /v1/auth/login": () => jsonResponse(200, loginResponse),
    "DELETE /v1/account": () => jsonResponse(200, { ok: true }),
  });
  const { service, vault } = makeService(t, { fetch: fetchImpl });
  await service.login({ email: "user@example.com", password: "super-secret" });
  const result = await service.deleteAccount("super-secret");

  assert.equal(result.ok, true);
  assert.equal(result.state.status, "logged_out");
  assert.equal(vault.entries.has(OFFICIAL_ACCOUNT_VAULT_KEY), false);
  assert.deepEqual(fetchImpl.calls.find((call) => call.path === "/v1/account").body, { password: "super-secret" });
});

test("invalid input fails before any network call", async (t) => {
  const fetchImpl = fakeFetch({});
  const { service } = makeService(t, { fetch: fetchImpl });

  const shortPassword = await service.register({ email: "user@example.com", password: "short" });
  assert.equal(shortPassword.ok, false);
  assert.equal(shortPassword.code, "invalid_input");
  const badEmail = await service.register({ email: "not-an-email", password: "super-secret" });
  assert.equal(badEmail.ok, false);
  assert.equal(badEmail.code, "invalid_input");
  assert.equal(fetchImpl.calls.length, 0);
});

test("restored sessions expose the device token to main but never to the renderer state", async (t) => {
  const vault = fakeVault({
    [OFFICIAL_ACCOUNT_VAULT_KEY]: {
      accessToken: "access-restored",
      refreshToken: "refresh-restored",
      deviceToken: "device-restored",
      apiUrl: "https://relay.example.com",
      userId: "user-restored",
      email: "restored@example.com",
    },
  });
  const { service } = makeService(t, { vault });

  assert.equal(service.getDeviceToken(), "device-restored");
  const state = service.getState();
  assert.equal(state.status, "logged_in");
  assert.equal(state.user?.email, "restored@example.com");
  assert.equal(JSON.stringify(state).includes("device-restored"), false);
  assert.equal(JSON.stringify(state).includes("access-restored"), false);
});

test("a corrupt vault entry is ignored instead of trusting partial tokens", async (t) => {
  const vault = fakeVault({ [OFFICIAL_ACCOUNT_VAULT_KEY]: { accessToken: "only-one" } });
  const { service } = makeService(t, { vault });
  assert.equal(service.isLoggedIn(), false);
  assert.equal(service.getState().status, "logged_out");
});
