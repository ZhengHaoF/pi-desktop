/**
 * Admin backend tests: account-ban migration, disabled-user gating across
 * login/refresh/access-token/WS, relay SMTP quota accounting, and the
 * `/admin` + `/v1/admin/*` HTTP surface (auth, lockout, every mutation,
 * durable audit trail).
 *
 * The admin UI shell itself is owned by `src/admin-ui.ts`; these tests only
 * assert the transport-level contract around `renderAdminHtml()`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import { RelayHub } from "../src/hub.ts";
import { AccountStore, hashPassword } from "../src/account-store.ts";
import { Mailer, SmtpQuotaExceededError, parseFromAddress, type MailMessage } from "../src/mailer.ts";
import { AuthHttpHandler } from "../src/auth-http.ts";
import { ADMIN_CSP, AdminHttpHandler, tokensMatch } from "../src/admin-http.ts";
import { renderAdminHtml } from "../src/admin-ui.ts";
import type { RelayConfig } from "../src/config.ts";

const PASSWORD = "correct-horse-9";
const ADMIN_TOKEN = "test-admin-token-9f3c1b";

function testConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  const base: RelayConfig = {
    port: 0,
    cipherRequired: true,
    pairingRequired: false,
    replayWindowMs: 120_000,
    rateLimitMax: 10_000,
    rateLimitWindowMs: 60_000,
    pairingTtlMs: 60_000,
    pairingMaxAttempts: 3,
    heartbeatIntervalMs: 60_000,
    transferDir: "",
    transferMaxBytes: 1024,
    transferQuotaBytes: 1024,
    transferTtlMs: 10_000,
    transferUploadIdleMs: 1_000,
    authEnabled: true,
    authRequired: false,
    publicBaseUrl: "http://relay.test",
    maxDevicesPerUser: 8,
    accessTokenTtlMs: 60_000,
    refreshTokenTtlMs: 600_000,
    emailTokenTtlMs: 600_000,
    smtpMaxPerHour: 60,
    smtpMaxPerDay: 300,
    adminToken: ADMIN_TOKEN,
  };
  return Object.assign(base, overrides);
}

// ------------------------------------------------------------------ helpers --

function asRecord(value: unknown): Record<string, unknown> {
  return (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
}

function errorCode(response: ApiResponse): string {
  return String(asRecord(response.body.error).code ?? "");
}

interface ApiResponse {
  status: number;
  body: Record<string, unknown>;
  text: string;
  contentType: string | null;
  headers: Headers;
}

interface Harness {
  config: RelayConfig;
  store: AccountStore;
  mailer: Mailer;
  mails: MailMessage[];
  hub: RelayHub;
  httpBase: string;
  wsBase: string;
  api: (
    path: string,
    init?: { method?: string; body?: unknown; token?: string; ip?: string; headers?: Record<string, string> },
  ) => Promise<ApiResponse>;
  /** `/v1/admin/*` call with the admin bearer token by default. */
  admin: (
    path: string,
    init?: { method?: string; body?: unknown; token?: string; ip?: string },
  ) => Promise<ApiResponse>;
  close: () => Promise<void>;
}

async function startHarness(overrides: Partial<RelayConfig> = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "pi-admin-"));
  const config = testConfig(overrides);
  const store = new AccountStore({ path: join(dir, "accounts.sqlite") });
  const mails: MailMessage[] = [];
  const mailer = new Mailer({
    transport: async (message) => {
      mails.push(message);
    },
    publicBaseUrl: config.publicBaseUrl ?? "http://relay.test",
    maxPerHour: config.smtpMaxPerHour ?? 60,
    maxPerDay: config.smtpMaxPerDay ?? 300,
  });
  const hub = new RelayHub(config, { store });
  const authHttp = new AuthHttpHandler({ config, store, mailer, hooks: hub });
  const adminHttp = new AdminHttpHandler({
    config,
    store,
    mailer,
    hooks: {
      relayStats: () => ({
        onlineHosts: hub.registry.onlineHosts().length,
        onlineDevices: hub.registry.onlineDevices().length,
        activeTransfers: 0,
      }),
      onlineDeviceIds: (userId) => hub.onlineDeviceIds(userId),
      closeUserPeers: (userId, code, reason) => hub.closeUserPeers(userId, code, reason),
      closeDevicePeers: (userId, deviceId, code, reason) => hub.closeDevicePeers(userId, deviceId, code, reason),
      broadcastAccountDevices: (userId) => hub.broadcastAccountDevices(userId),
    },
  });
  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    void (async () => {
      if (await adminHttp.handle(req, res, url)) return;
      if (await authHttp.handle(req, res, url)) return;
      if (url.pathname === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, adminEnabled: Boolean(config.adminToken) }));
        return;
      }
      if (!res.headersSent) {
        res.writeHead(404);
        res.end();
      }
    })();
  });
  httpServer.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const httpBase = `http://127.0.0.1:${port}`;

  const api: Harness["api"] = async (path, init = {}) => {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    if (init.ip) headers["x-real-ip"] = init.ip;
    const res = await fetch(`${httpBase}${path}`, {
      method: init.method ?? "GET",
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = asRecord(JSON.parse(text));
    } catch {
      body = { raw: text };
    }
    return { status: res.status, body, text, contentType: res.headers.get("content-type"), headers: res.headers };
  };

  return {
    config,
    store,
    mailer,
    mails,
    hub,
    httpBase,
    wsBase: `ws://127.0.0.1:${port}`,
    api,
    admin: (path, init = {}) => api(path, { ...init, token: init.token ?? ADMIN_TOKEN }),
    close: async () => {
      for (const peer of [...hub.registry.onlineHosts(), ...hub.registry.onlineDevices()]) {
        peer.close(1000, "shutdown");
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        setTimeout(resolve, 500).unref();
      });
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Create a user directly in the store (mail round-trips are not under test). */
function seedUser(h: Harness, email: string, options: { verified?: boolean } = {}): string {
  const created = h.store.createUser({ email, password: PASSWORD });
  assert.ok(created.ok, `createUser(${email}) failed`);
  if (options.verified !== false) h.store.markEmailVerified(created.user.id);
  return created.user.id;
}

interface LoginResult {
  user: { id: string; email: string; emailVerified: boolean; createdAt: number };
  accessToken: string;
  refreshToken: string;
  deviceToken: string;
}

async function login(
  h: Harness,
  email: string,
  deviceId: string,
  options: { password?: string; role?: "host" | "device"; e2eePub?: string } = {},
): Promise<LoginResult> {
  const response = await h.api("/v1/auth/login", {
    method: "POST",
    body: {
      email,
      password: options.password ?? PASSWORD,
      deviceId,
      role: options.role ?? "device",
      ...(options.e2eePub ? { e2eePub: options.e2eePub } : {}),
    },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as unknown as LoginResult;
}

// -------------------------------------------------------------- WS helpers --

interface HelloOutcome {
  ws: WebSocket;
  ack?: Record<string, unknown>;
  close?: { code: number; reason: string };
  closed: () => Promise<{ code: number; reason: string }>;
}

function helloFrame(role: "host" | "device", deviceToken: string): string {
  return JSON.stringify({
    v: 1,
    traceId: "hello",
    ts: Date.now(),
    nonce: randomUUID(),
    role,
    payload: { kind: "hello", protocolVersion: 1, appVersion: "0.1.0", auth: { deviceToken } },
  });
}

/** Connect + hello; resolves with whichever of hello_ack / close arrives first. */
async function helloOutcome(h: Harness, role: "host" | "device", deviceToken: string): Promise<HelloOutcome> {
  const ws = new WebSocket(`${h.wsBase}/ws?role=${role}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  let closeInfo: { code: number; reason: string } | undefined;
  const closeWaiters: ((info: { code: number; reason: string }) => void)[] = [];
  ws.on("close", (code, reason) => {
    closeInfo = { code, reason: String(reason) };
    for (const waiter of closeWaiters.splice(0)) waiter(closeInfo);
  });
  const closed = (): Promise<{ code: number; reason: string }> => {
    if (closeInfo) return Promise.resolve(closeInfo);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ code: -1, reason: "timeout" }), 3_000);
      timer.unref?.();
      closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  };
  const first = await new Promise<{ ack?: Record<string, unknown>; close?: { code: number; reason: string } }>(
    (resolve) => {
      ws.on("message", (data: Buffer) => {
        const frame = asRecord(JSON.parse(data.toString("utf8")));
        const payload = asRecord(frame.payload);
        if (payload.kind === "hello_ack") resolve({ ack: payload });
      });
      void closed().then((info) => resolve(info.code === -1 ? {} : { close: info }));
      ws.send(helloFrame(role, deviceToken));
    },
  );
  return { ws, ...first, closed };
}

function fakePeer(h: Harness, userId: string, deviceId: string, role: "host" | "device" = "device"): void {
  h.hub.registry.register({
    id: deviceId,
    role,
    userId,
    protocolVersion: 1,
    connectedAt: Date.now(),
    send: () => {},
    close: () => {},
  });
}

// ---------------------------------------------------------------- migration --

test("account store: migrating a pre-ban database adds disabled_at and keeps rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-admin-migrate-"));
  const path = join(dir, "accounts.sqlite");
  const legacyUserId = "legacy-user-1";
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        email_verified_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE devices (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL,
        label TEXT,
        e2ee_public_key TEXT,
        device_token_hash TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER
      );
    `);
    legacy
      .prepare("INSERT INTO users (id, email, password_hash, email_verified_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(legacyUserId, "old@example.com", hashPassword(PASSWORD), Date.now(), Date.now());
    legacy
      .prepare("INSERT INTO devices (id, user_id, role, created_at) VALUES (?, ?, 'host', ?)")
      .run("legacy-host", legacyUserId, Date.now());
    legacy.close();

    const store = new AccountStore({ path });
    try {
      const user = store.findUserByEmail("old@example.com");
      assert.ok(user, "pre-existing user must survive the migration");
      assert.equal(user.disabled, false);
      assert.equal(user.disabledAt, null);
      assert.equal(store.listDevices(legacyUserId).length, 1, "device rows survive");
      assert.equal(store.adminStats().totalDevices, 1);
      // Banning a migrated row works with the newly added column.
      assert.deepEqual(store.setUserDisabled(legacyUserId, true).ok, true);
      assert.equal(store.findUserById(legacyUserId)?.disabled, true);
    } finally {
      store.close();
    }

    const inspect = new DatabaseSync(path);
    const columns = inspect.prepare("PRAGMA table_info(users)").all() as unknown as { name?: string }[];
    const tables = inspect.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as {
      name?: string;
    }[];
    inspect.close();
    assert.ok(
      columns.some((column) => column.name === "disabled_at"),
      "disabled_at column must exist after migrate()",
    );
    assert.ok(
      tables.some((table) => table.name === "admin_audit"),
      "admin_audit table must exist after migrate()",
    );

    // Re-opening an already migrated database must be a no-op.
    const again = new AccountStore({ path });
    try {
      assert.equal(again.findUserById(legacyUserId)?.disabled, true, "ban state persists across restarts");
      assert.equal(again.listAdminAudit(10).length, 0);
    } finally {
      again.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------- mailer --

test("mailer: enforces global hourly/daily SMTP quotas and exposes counters", async () => {
  let now = 1_700_000_000_000;
  const deliveries: MailMessage[] = [];
  const mailer = new Mailer({
    transport: async (message) => {
      deliveries.push(message);
    },
    maxPerHour: 2,
    maxPerDay: 3,
    now: () => now,
  });
  const send = (): Promise<void> => mailer.sendMail({ to: "user@example.com", subject: "s", text: "t" });

  assert.deepEqual(mailer.stats(), { sentLastHour: 0, sentLastDay: 0, failedTotal: 0, maxPerHour: 2, maxPerDay: 3 });
  await send();
  await send();
  assert.equal(deliveries.length, 2);
  await assert.rejects(send, (error: unknown) => {
    assert.ok(error instanceof SmtpQuotaExceededError);
    assert.equal(error.code, "smtp_quota_exceeded");
    assert.match(error.message, /quota exceeded/i);
    return true;
  });
  assert.equal(deliveries.length, 2, "the quota check must run before any transport work");

  // One hour later the hourly window has rolled over; the daily cap is near.
  now += 61 * 60_000;
  await send();
  assert.deepEqual(mailer.stats(), { sentLastHour: 1, sentLastDay: 3, failedTotal: 0, maxPerHour: 2, maxPerDay: 3 });
  await assert.rejects(send, /24h/);
  assert.equal(deliveries.length, 3);

  // Transport failures are counted separately and never consume quota.
  const failing = new Mailer({
    transport: async () => {
      throw new Error("smtp down");
    },
    maxPerHour: 5,
    maxPerDay: 5,
    now: () => now,
  });
  await assert.rejects(() => failing.sendMail({ to: "user@example.com", subject: "s", text: "t" }), /smtp down/);
  assert.equal(failing.stats().failedTotal, 1);
  assert.equal(failing.stats().sentLastHour, 0);

  // The uncommitted parseFromAddress fix must survive the quota refactor.
  let envelope: { from: string; fromName?: string } | undefined;
  const named = new Mailer({
    smtp: { host: "smtp.example.com", port: 465, secure: true, from: "Pi Agent Desktop <sender@example.com>" },
    transport: async (_message, env) => {
      envelope = env;
    },
  });
  await named.sendMail({ to: "user@example.com", subject: "s", text: "t" });
  assert.deepEqual(envelope, { from: "sender@example.com", fromName: "Pi Agent Desktop" });
  assert.deepEqual(parseFromAddress("<sender@example.com>"), { from: "sender@example.com" });
});

// ------------------------------------------------------------- admin basics --

test("admin: surface 404s when RELAY_ADMIN_TOKEN is unset", async () => {
  const h = await startHarness({ adminToken: undefined });
  try {
    assert.equal((await h.api("/admin")).status, 404);
    assert.equal((await h.api("/admin/")).status, 404);
    assert.equal((await h.api("/v1/admin/overview")).status, 404);
    assert.equal((await h.api("/v1/admin/users")).status, 404);
    assert.equal((await h.api("/v1/admin/audit")).status, 404);
    const health = await h.api("/healthz");
    assert.equal(health.body.adminEnabled, false);
  } finally {
    await h.close();
  }
});

test("admin: shell serves CSP-locked HTML and the API requires a timing-safe bearer token", async () => {
  const h = await startHarness();
  try {
    const health = await h.api("/healthz");
    assert.equal(health.body.adminEnabled, true);

    const shell = await h.api("/admin");
    assert.equal(shell.status, 200);
    assert.match(shell.contentType ?? "", /text\/html; charset=utf-8/);
    assert.equal(shell.headers.get("content-security-policy"), ADMIN_CSP);
    assert.equal(
      shell.headers.get("content-security-policy"),
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    );
    assert.equal(shell.headers.get("cache-control"), "no-store");
    assert.equal(shell.headers.get("x-content-type-options"), "nosniff");
    assert.equal(shell.text, renderAdminHtml());
    assert.equal((await h.api("/admin/")).status, 200);

    // Missing, malformed and wrong tokens are all 401 unauthorized.
    for (const init of [{}, { token: "wrong-token" }, { token: "" }]) {
      const response = await h.api("/v1/admin/overview", init);
      assert.equal(response.status, 401);
      assert.equal(errorCode(response), "unauthorized");
    }
    assert.equal((await h.api("/v1/admin/*", { headers: { authorization: "Basic abc" } })).status, 401);

    assert.equal(tokensMatch(ADMIN_TOKEN, ADMIN_TOKEN), true);
    assert.equal(tokensMatch(ADMIN_TOKEN, `${ADMIN_TOKEN}x`), false);

    const overview = await h.admin("/v1/admin/overview");
    assert.equal(overview.status, 200);
    assert.equal(overview.body.ok, true);
    assert.equal((await h.api("/v1/admin/nope")).status, 401, "unknown routes are still behind auth");
    assert.equal((await h.admin("/v1/admin/nope")).status, 404);
  } finally {
    await h.close();
  }
});

test("admin: failed bearer attempts are rate limited per client IP", async () => {
  const h = await startHarness();
  try {
    const ip = "203.0.113.9";
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const response = await h.api("/v1/admin/overview", { token: `bad-${attempt}`, ip });
      assert.equal(response.status, 401, `attempt ${attempt}`);
    }
    const locked = await h.api("/v1/admin/overview", { token: ADMIN_TOKEN, ip });
    assert.equal(locked.status, 429);
    assert.equal(errorCode(locked), "rate_limited");

    // The lockout is per IP: another client (and the loopback default) is fine.
    assert.equal((await h.api("/v1/admin/overview", { token: ADMIN_TOKEN, ip: "198.51.100.4" })).status, 200);
    assert.equal((await h.admin("/v1/admin/overview")).status, 200);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------- read api --

test("admin: overview, user list, user detail and audit shapes", async () => {
  const h = await startHarness();
  try {
    const aliceId = seedUser(h, "alice@example.com");
    const bobId = seedUser(h, "bob@example.com", { verified: false });
    seedUser(h, "carol@example.com");
    await login(h, "alice@example.com", "alice-device");
    await login(h, "alice@example.com", "alice-host", { role: "host", e2eePub: "A".repeat(43) });
    h.store.setUserDisabled(bobId, true);
    fakePeer(h, aliceId, "alice-device");

    const overview = await h.admin("/v1/admin/overview");
    assert.equal(overview.status, 200);
    const stats = asRecord(overview.body.stats);
    assert.equal(stats.totalUsers, 3);
    assert.equal(stats.verifiedUsers, 2);
    assert.equal(stats.unverifiedUsers, 1);
    assert.equal(stats.disabledUsers, 1);
    assert.equal(stats.totalDevices, 2);
    assert.equal(stats.activeSessions, 2);
    const relay = asRecord(overview.body.relay);
    assert.equal(relay.onlineDevices, 1);
    assert.equal(relay.onlineHosts, 0);
    assert.equal(relay.activeTransfers, 0);
    assert.equal(relay.cipherRequired, true);
    assert.equal(relay.authEnabled, true);
    assert.equal(relay.authRequired, false);
    assert.equal(relay.mailerEnabled, true);
    const smtp = asRecord(overview.body.smtp);
    // New-device alert mails are fire-and-forget, so only the shape and the
    // configured ceilings are stable here (exact counters live in the mailer test).
    assert.equal(typeof smtp.sentLastHour, "number");
    assert.equal(typeof smtp.sentLastDay, "number");
    assert.ok((smtp.sentLastDay as number) <= 2, "at most one alert per login");
    assert.equal(smtp.failedTotal, 0);
    assert.equal(smtp.maxPerHour, 60);
    assert.equal(smtp.maxPerDay, 300);
    assert.equal(typeof overview.body.now, "number");

    const all = await h.admin("/v1/admin/users");
    assert.equal(all.status, 200);
    const allUsers = all.body.users as Record<string, unknown>[];
    assert.equal(all.body.total, 3);
    assert.equal(allUsers.length, 3);
    const aliceRow = allUsers.find((user) => user.email === "alice@example.com");
    assert.ok(aliceRow);
    assert.equal(aliceRow.deviceCount, 2, "both registered devices are counted");
    assert.equal(aliceRow.activeDeviceCount, 2);
    assert.equal(aliceRow.onlineDeviceCount, 1);
    assert.equal(aliceRow.disabled, false);
    assert.equal(aliceRow.disabledAt, null);
    assert.equal(typeof aliceRow.createdAt, "number");
    const bobRow = allUsers.find((user) => user.email === "bob@example.com");
    assert.ok(bobRow);
    assert.equal(bobRow.disabled, true);
    assert.equal(typeof bobRow.disabledAt, "number");

    const searched = await h.admin("/v1/admin/users?search=bob");
    assert.equal(searched.body.total, 1);
    assert.equal((searched.body.users as Record<string, unknown>[])[0]?.email, "bob@example.com");

    const disabled = await h.admin("/v1/admin/users?filter=disabled");
    assert.equal(disabled.body.total, 1);
    assert.equal((disabled.body.users as Record<string, unknown>[])[0]?.id, bobId);

    const unverified = await h.admin("/v1/admin/users?filter=unverified");
    assert.equal(unverified.body.total, 1);
    const verified = await h.admin("/v1/admin/users?filter=verified");
    assert.equal(verified.body.total, 2);

    const page = await h.admin("/v1/admin/users?limit=1&offset=0");
    assert.equal((page.body.users as unknown[]).length, 1);
    assert.equal(page.body.total, 3);
    const page2 = await h.admin("/v1/admin/users?limit=1&offset=1");
    assert.notEqual(
      (page.body.users as Record<string, unknown>[])[0]?.id,
      (page2.body.users as Record<string, unknown>[])[0]?.id,
    );
    // Garbage params fall back to defaults instead of failing.
    assert.equal((await h.admin("/v1/admin/users?limit=abc&offset=-5&filter=bogus")).status, 200);

    const detail = await h.admin(`/v1/admin/users/${aliceId}`);
    assert.equal(detail.status, 200);
    const user = asRecord(detail.body.user);
    assert.equal(user.id, aliceId);
    assert.equal(user.email, "alice@example.com");
    assert.equal(user.emailVerified, true);
    assert.equal(user.disabled, false);
    assert.equal(user.disabledAt, null);
    const devices = detail.body.devices as Record<string, unknown>[];
    assert.equal(devices.length, 2);
    const online = devices.find((device) => device.online === true);
    assert.ok(online, "the live registry peer must be reported online");
    assert.ok(devices.some((device) => device.role === "host" && device.e2eePublicKey));

    assert.equal((await h.admin(`/v1/admin/users/${randomUUID()}`)).status, 404);
    assert.equal((await h.admin("/v1/admin/users/does-not-exist")).status, 404);

    assert.equal((await h.admin(`/v1/admin/users/${aliceId}/devices/${"x"}/revoke`, { method: "POST" })).status, 404);
    assert.equal((await h.admin("/v1/admin/audit")).body.ok, true);
    assert.equal((await h.admin(`/v1/admin/users/${aliceId}/verify`, { method: "GET" })).status, 404);
  } finally {
    await h.close();
  }
});

// ------------------------------------------------------------------ actions --

test("admin: disable blocks login/refresh/access/WS and enable restores access", async () => {
  const h = await startHarness();
  try {
    const userId = seedUser(h, "ban@example.com");
    const session = await login(h, "ban@example.com", "ban-device");
    const socket = await helloOutcome(h, "device", session.deviceToken);
    assert.ok(socket.ack, "the socket must be accepted before the ban");
    assert.equal(h.hub.registry.get("ban-device")?.userId, userId);

    const disabled = await h.admin(`/v1/admin/users/${userId}/disable`, {
      method: "POST",
      body: { reason: "spam" },
      ip: "192.0.2.10",
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.ok, true);

    const close = await socket.closed();
    assert.equal(close.code, 4003);
    assert.equal(close.reason, "account disabled");

    const stored = h.store.findUserById(userId);
    assert.equal(stored?.disabled, true);
    assert.equal(typeof stored?.disabledAt, "number");
    assert.deepEqual(h.store.listDevices(userId), [], "all devices are revoked");

    // Wrong password must still look like wrong credentials (no ban leak).
    const wrongPassword = await h.api("/v1/auth/login", {
      method: "POST",
      body: { email: "ban@example.com", password: "not-the-password", deviceId: "ban-device" },
    });
    assert.equal(wrongPassword.status, 401);
    assert.equal(errorCode(wrongPassword), "invalid_credentials");

    const blocked = await h.api("/v1/auth/login", {
      method: "POST",
      body: { email: "ban@example.com", password: PASSWORD, deviceId: "ban-device" },
    });
    assert.equal(blocked.status, 403);
    assert.equal(errorCode(blocked), "account_disabled");

    const refresh = await h.api("/v1/auth/refresh", {
      method: "POST",
      body: { refreshToken: session.refreshToken },
    });
    assert.equal(refresh.status, 401);
    assert.equal(errorCode(refresh), "invalid_refresh_token");

    const access = await h.api("/v1/devices", { token: session.accessToken });
    assert.equal(access.status, 401);
    assert.equal(errorCode(access), "invalid_token");

    const rehello = await helloOutcome(h, "device", session.deviceToken);
    assert.equal(rehello.close?.code, 4003);
    assert.equal(rehello.close?.reason, "device revoked");

    const events = h.store.listAdminAudit(10);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.action, "disable");
    assert.equal(events[0]?.target, userId);
    assert.equal(events[0]?.detail, "spam");
    assert.equal(events[0]?.actorIp, "192.0.2.10");
    assert.equal(typeof events[0]?.createdAt, "number");

    const enabled = await h.admin(`/v1/admin/users/${userId}/enable`, { method: "POST" });
    assert.equal(enabled.status, 200);
    assert.equal(h.store.findUserById(userId)?.disabled, false);
    const restored = await login(h, "ban@example.com", "ban-device-2");
    assert.equal(restored.user.emailVerified, true);
    const audit = await h.admin("/v1/admin/audit");
    const actions = (audit.body.events as Record<string, unknown>[]).map((event) => event.action);
    assert.deepEqual(actions, ["enable", "disable"]);

    assert.equal((await h.admin(`/v1/admin/users/${randomUUID()}/disable`, { method: "POST" })).status, 404);
    assert.equal((await h.admin(`/v1/admin/users/${randomUUID()}/enable`, { method: "POST" })).status, 404);
  } finally {
    await h.close();
  }
});

test("admin: verify marks the email verified and audits the actor IP", async () => {
  const h = await startHarness();
  try {
    const userId = seedUser(h, "verify@example.com", { verified: false });
    assert.equal(h.store.findUserById(userId)?.emailVerified, false);
    const response = await h.admin(`/v1/admin/users/${userId}/verify`, { method: "POST", ip: "198.51.100.7" });
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.equal(h.store.findUserById(userId)?.emailVerified, true);
    const [event] = h.store.listAdminAudit(5);
    assert.equal(event?.action, "verify");
    assert.equal(event?.actorIp, "198.51.100.7");
    assert.equal((await h.admin(`/v1/admin/users/${randomUUID()}/verify`, { method: "POST" })).status, 404);
  } finally {
    await h.close();
  }
});

test("admin: kick revokes every device and closes live sockets with 4003", async () => {
  const h = await startHarness();
  try {
    const userId = seedUser(h, "kick@example.com");
    const phone = await login(h, "kick@example.com", "kick-phone");
    const host = await login(h, "kick@example.com", "kick-host", { role: "host", e2eePub: "B".repeat(43) });
    const phoneSocket = await helloOutcome(h, "device", phone.deviceToken);
    const hostSocket = await helloOutcome(h, "host", host.deviceToken);
    assert.ok(phoneSocket.ack);
    assert.ok(hostSocket.ack);

    const kicked = await h.admin(`/v1/admin/users/${userId}/kick`, { method: "POST" });
    assert.equal(kicked.status, 200);
    assert.equal(kicked.body.kickedDevices, 2);
    for (const socket of [phoneSocket, hostSocket]) {
      const close = await socket.closed();
      assert.equal(close.code, 4003);
      assert.equal(close.reason, "device revoked");
    }
    assert.deepEqual(h.store.listDevices(userId), []);
    assert.equal((await h.api("/v1/devices", { token: phone.accessToken })).status, 401);
    const [event] = h.store.listAdminAudit(5);
    assert.equal(event?.action, "kick");
    assert.equal(event?.target, userId);
    assert.match(event?.detail ?? "", /2 device/);
    assert.equal((await h.admin(`/v1/admin/users/${randomUUID()}/kick`, { method: "POST" })).status, 404);
  } finally {
    await h.close();
  }
});

test("admin: single device revoke is ownership-scoped and closes only that socket", async () => {
  const h = await startHarness();
  try {
    const userId = seedUser(h, "revoke@example.com");
    seedUser(h, "other@example.com");
    const keep = await login(h, "revoke@example.com", "keep-device");
    const drop = await login(h, "revoke@example.com", "drop-device");
    await login(h, "other@example.com", "foreign-device");
    const keepSocket = await helloOutcome(h, "device", keep.deviceToken);
    const dropSocket = await helloOutcome(h, "device", drop.deviceToken);
    assert.ok(keepSocket.ack);
    assert.ok(dropSocket.ack);

    const crossAccount = await h.admin(`/v1/admin/users/${userId}/devices/foreign-device/revoke`, { method: "POST" });
    assert.equal(crossAccount.status, 404);
    assert.ok(h.store.getDevice("foreign-device"), "another account's device is untouched");

    const revoked = await h.admin(`/v1/admin/users/${userId}/devices/drop-device/revoke`, { method: "POST" });
    assert.equal(revoked.status, 200);
    const close = await dropSocket.closed();
    assert.equal(close.code, 4003);
    assert.equal(close.reason, "device revoked");
    assert.equal(h.store.getDevice("drop-device")?.revokedAt !== undefined, true);
    assert.equal(h.store.getDevice("keep-device")?.revokedAt, undefined);
    assert.equal(h.hub.registry.get("keep-device")?.id, "keep-device");
    const [event] = h.store.listAdminAudit(5);
    assert.equal(event?.action, "revoke");
    assert.equal(event?.target, `${userId}/drop-device`);
    keepSocket.ws.close();
  } finally {
    await h.close();
  }
});

test("admin: delete removes the account, kicks sockets and leaves an audit trail", async () => {
  const h = await startHarness();
  try {
    const userId = seedUser(h, "delete@example.com");
    const session = await login(h, "delete@example.com", "delete-device");
    const socket = await helloOutcome(h, "device", session.deviceToken);
    assert.ok(socket.ack);

    const deleted = await h.admin(`/v1/admin/users/${userId}`, { method: "DELETE", ip: "203.0.113.44" });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.ok, true);
    const close = await socket.closed();
    assert.equal(close.code, 4003);
    assert.equal(close.reason, "account deleted");
    assert.equal(h.store.findUserById(userId), undefined);
    assert.equal((await h.admin(`/v1/admin/users/${userId}`)).status, 404);
    assert.equal((await h.admin(`/v1/admin/users/${userId}`, { method: "DELETE" })).status, 404);
    const [event] = h.store.listAdminAudit(5);
    assert.equal(event?.action, "delete");
    assert.equal(event?.target, userId);
    assert.equal(event?.actorIp, "203.0.113.44");
    // The address can be registered again after a hard delete.
    const loginAgain = await h.api("/v1/auth/login", {
      method: "POST",
      body: { email: "delete@example.com", password: PASSWORD, deviceId: "delete-device" },
    });
    assert.equal(loginAgain.status, 401);
  } finally {
    await h.close();
  }
});

test("admin: prune clears expired tokens/sessions and is audited", async () => {
  const h = await startHarness();
  try {
    const userId = seedUser(h, "prune@example.com");
    h.store.issueEmailToken(userId, "reset", 1);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    const response = await h.admin("/v1/admin/prune", { method: "POST" });
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    const [event] = h.store.listAdminAudit(5);
    assert.equal(event?.action, "prune");
    assert.equal(event?.target, "expired-tokens-and-sessions");
    assert.equal(typeof event?.actorIp, "string");
    assert.ok((event?.actorIp ?? "").length > 0, "the client IP is captured from the socket fallback");
  } finally {
    await h.close();
  }
});

test("admin: audit honours limit and lists newest events first", async () => {
  const h = await startHarness();
  try {
    const first = seedUser(h, "a1@example.com");
    const second = seedUser(h, "a2@example.com");
    h.store.appendAdminAudit({ action: "verify", target: first, actorIp: "10.0.0.1" });
    await new Promise<void>((resolve) => setTimeout(resolve, 3));
    h.store.appendAdminAudit({ action: "disable", target: second, detail: "why", actorIp: "10.0.0.2" });
    h.store.appendAdminAudit({ action: "enable", target: second });

    const listed = await h.admin("/v1/admin/audit?limit=2");
    assert.equal(listed.status, 200);
    const events = listed.body.events as Record<string, unknown>[];
    assert.equal(events.length, 2);
    assert.equal(events[0]?.action, "enable");
    assert.equal(events[1]?.action, "disable");
    assert.equal(events[1]?.detail, "why");
    assert.equal(events[1]?.actorIp, "10.0.0.2");
    assert.equal(typeof events[0]?.id, "string");
    assert.equal(typeof events[0]?.createdAt, "number");

    const one = await h.admin("/v1/admin/audit?limit=1");
    assert.equal((one.body.events as unknown[]).length, 1);
    // Out-of-range limits are clamped instead of throwing.
    assert.equal(((await h.admin("/v1/admin/audit?limit=9999")).body.events as unknown[]).length, 3);
    assert.equal(((await h.admin("/v1/admin/audit?limit=0")).body.events as unknown[]).length, 1);
  } finally {
    await h.close();
  }
});
