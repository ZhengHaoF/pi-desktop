/**
 * Official account end-to-end tests: SQLite store, HTTP auth API, SMTP
 * templates, and the account plane on the WebSocket relay.
 *
 * Covers the contract flow: register → unverified login 403 → verify → login →
 * second host login → automatic same-account routing → cross-account denial →
 * `account.devices.changed` → revoke closes WS 4003 → password reset revokes
 * everything → account deletion → mailer templates.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { RelayHub } from "../src/hub.ts";
import { AccountStore } from "../src/account-store.ts";
import { Mailer, buildMimeMessage, dotStuff, parseFromAddress, type MailMessage } from "../src/mailer.ts";
import { AuthHttpHandler } from "../src/auth-http.ts";
import { ConnectionRegistry, type PeerMeta } from "../src/registry.ts";
import { AuditLog } from "../src/audit.ts";
import type { RelayConfig } from "../src/config.ts";

const PASSWORD = "correct-horse-9";
const NEW_PASSWORD = "battery-staple-7";

function pub(): string {
  return randomBytes(32).toString("base64url");
}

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
  };
  return Object.assign(base, overrides);
}

// ------------------------------------------------------------------ helpers --

function asRecord(value: unknown): Record<string, unknown> {
  return (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

interface ApiResponse {
  status: number;
  body: Record<string, unknown>;
  text: string;
  contentType: string | null;
}

interface AccountDeviceDTO {
  deviceId: string;
  role: "host" | "device";
  label?: string;
  e2eePublicKey?: string;
  online: boolean;
  lastSeenAt?: number;
  createdAt: number;
}

interface LoginResult {
  user: { id: string; email: string; emailVerified: boolean; createdAt: number };
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string;
  deviceToken: string;
  devices: AccountDeviceDTO[];
}

interface Harness {
  config: RelayConfig;
  store: AccountStore;
  hub: RelayHub;
  mailer: Mailer;
  mails: MailMessage[];
  httpBase: string;
  wsBase: string;
  api: (
    path: string,
    init?: { method?: string; body?: unknown; token?: string; rawBody?: string },
  ) => Promise<ApiResponse>;
  close: () => Promise<void>;
}

async function startHarness(
  overrides: Partial<RelayConfig> = {},
  authOptions: {
    rateLimits?: { ip?: { max: number; windowMs: number }; email?: { max: number; windowMs: number } };
  } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "pi-account-"));
  const config = testConfig(overrides);
  const store = new AccountStore({ path: join(dir, "accounts.sqlite") });
  const mails: MailMessage[] = [];
  const mailer = new Mailer({
    transport: async (message) => {
      mails.push(message);
    },
    publicBaseUrl: config.publicBaseUrl ?? "http://relay.test",
  });
  const hub = new RelayHub(config, { store });
  const authHttp = new AuthHttpHandler({ config, store, mailer, hooks: hub, ...authOptions });
  const httpServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    void authHttp.handle(req, res, url).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  httpServer.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const httpBase = `http://127.0.0.1:${port}`;

  return {
    config,
    store,
    hub,
    mailer,
    mails,
    httpBase,
    wsBase: `ws://127.0.0.1:${port}`,
    api: async (path, init = {}) => {
      const headers: Record<string, string> = {};
      if (init.body !== undefined || init.rawBody !== undefined) headers["content-type"] = "application/json";
      if (init.token) headers.authorization = `Bearer ${init.token}`;
      const res = await fetch(`${httpBase}${path}`, {
        method: init.method ?? "GET",
        headers,
        ...(init.rawBody !== undefined
          ? { body: init.rawBody }
          : init.body !== undefined
            ? { body: JSON.stringify(init.body) }
            : {}),
      });
      const text = await res.text();
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(text);
        body = asRecord(parsed);
      } catch {
        body = { raw: text };
      }
      return { status: res.status, body, text, contentType: res.headers.get("content-type") };
    },
    close: async () => {
      for (const peer of [...hub.registry.onlineHosts(), ...hub.registry.onlineDevices()]) {
        peer.close(1000, "shutdown");
      }
      // Let the socket close events flush before the store disappears.
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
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

function errorCode(response: ApiResponse): string {
  return String(asRecord(response.body.error).code ?? "");
}

function lastMailTo(h: Harness, email: string): MailMessage {
  for (let i = h.mails.length - 1; i >= 0; i -= 1) {
    const mail = h.mails[i];
    if (mail && mail.to === email) return mail;
  }
  throw new Error(`no mail captured for ${email}`);
}

function tokenFromMail(mail: MailMessage, path: string): string {
  const match = new RegExp(`${path.replace(/\//g, "\\/")}\\?token=([A-Za-z0-9_-]+)`).exec(mail.text);
  assert.ok(match, `token missing in mail "${mail.subject}"`);
  return decodeURIComponent(match[1] ?? "");
}

async function register(h: Harness, email: string, password = PASSWORD): Promise<MailMessage> {
  const response = await h.api("/v1/auth/register", { method: "POST", body: { email, password } });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  // The server normalizes addresses to lowercase/trimmed.
  return lastMailTo(h, email.trim().toLowerCase());
}

async function verifyFromMail(h: Harness, mail: MailMessage, via: "api" | "html" = "api"): Promise<void> {
  const token = tokenFromMail(mail, "/verify-email");
  if (via === "html") {
    const response = await h.api(`/verify-email?token=${encodeURIComponent(token)}`);
    assert.equal(response.status, 200);
    assert.match(response.contentType ?? "", /text\/html/);
    assert.match(response.text, /验证成功/);
    return;
  }
  const response = await h.api("/v1/auth/verify-email", { method: "POST", body: { token } });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.verified, true);
}

async function setupUser(h: Harness, email: string, password = PASSWORD): Promise<void> {
  const mail = await register(h, email, password);
  await verifyFromMail(h, mail, "api");
}

async function login(
  h: Harness,
  email: string,
  deviceId: string,
  options: { password?: string; role?: "host" | "device"; label?: string; e2eePub?: string } = {},
): Promise<LoginResult> {
  const response = await h.api("/v1/auth/login", {
    method: "POST",
    body: {
      email,
      password: options.password ?? PASSWORD,
      deviceId,
      role: options.role ?? "device",
      ...(options.label ? { label: options.label } : {}),
      ...(options.e2eePub ? { e2eePub: options.e2eePub } : {}),
    },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body as unknown as LoginResult;
}

// -------------------------------------------------------------- WS helpers --

interface Frame {
  traceId?: string;
  ts?: number;
  payload?: Record<string, unknown>;
}

class WsReader {
  readonly ws: WebSocket;
  private readonly queue: Frame[] = [];
  private readonly waiters: ((frame: Frame) => void)[] = [];
  private readonly closeWaiters: ((info: { code: number; reason: string }) => void)[] = [];
  private closeInfo: { code: number; reason: string } | undefined;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (data: Buffer) => {
      const frame = JSON.parse(data.toString("utf8")) as Frame;
      const waiter = this.waiters.shift();
      if (waiter) waiter(frame);
      else this.queue.push(frame);
    });
    ws.on("close", (code, reason) => {
      this.closeInfo = { code, reason: String(reason) };
      for (const waiter of this.closeWaiters.splice(0)) waiter(this.closeInfo);
    });
  }

  get isClosed(): boolean {
    return this.closeInfo !== undefined;
  }

  next(timeoutMs = 3_000): Promise<Frame> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for a ws frame")), timeoutMs);
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  async nextWhere(predicate: (frame: Frame) => boolean, timeoutMs = 3_000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("timed out waiting for a matching ws frame");
      const frame = await this.next(remaining);
      if (predicate(frame)) return frame;
    }
  }

  nextKind(kind: string, timeoutMs = 3_000): Promise<Frame> {
    return this.nextWhere((frame) => asRecord(frame.payload).kind === kind, timeoutMs);
  }

  nextTrace(traceId: string, timeoutMs = 3_000): Promise<Frame> {
    return this.nextWhere((frame) => frame.traceId === traceId, timeoutMs);
  }

  closed(timeoutMs = 3_000): Promise<{ code: number; reason: string }> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for a ws close")), timeoutMs);
      this.closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }
}

interface PeerHello {
  deviceId?: string;
  hostId?: string;
  label?: string;
  e2eePub?: string;
  deviceToken?: string;
}

function helloFrame(role: "host" | "device", options: PeerHello): string {
  return JSON.stringify({
    v: 1,
    traceId: "hello",
    ts: Date.now(),
    nonce: randomUUID(),
    role,
    ...(options.deviceId ? { deviceId: options.deviceId } : {}),
    ...(options.hostId ? { hostId: options.hostId } : {}),
    payload: {
      kind: "hello",
      protocolVersion: 1,
      appVersion: "0.1.0",
      ...(options.hostId ? { hostId: options.hostId } : {}),
      ...(options.label ? { label: options.label } : {}),
      ...(options.e2eePub ? { e2eePub: options.e2eePub } : {}),
      auth: options.deviceToken ? { deviceToken: options.deviceToken } : {},
    },
  });
}

async function openSocket(h: Harness, role: "host" | "device"): Promise<WsReader> {
  const ws = new WebSocket(`${h.wsBase}/ws?role=${role}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return new WsReader(ws);
}

/** Connect + hello, returning whichever of ack/close happens first. */
async function helloOutcome(
  h: Harness,
  role: "host" | "device",
  options: PeerHello,
): Promise<{ reader: WsReader; ack?: Record<string, unknown>; close?: { code: number; reason: string } }> {
  const reader = await openSocket(h, role);
  reader.ws.send(helloFrame(role, options));
  return new Promise((resolve) => {
    let settled = false;
    void reader
      .nextWhere((frame) => asRecord(frame.payload).kind === "hello_ack", 3_000)
      .then((frame) => {
        if (settled) return;
        settled = true;
        resolve({ reader, ack: asRecord(frame.payload) });
      })
      .catch(() => undefined);
    void reader.closed(3_000).then((info) => {
      if (settled) return;
      settled = true;
      resolve({ reader, close: info });
    });
  });
}

async function openPeer(
  h: Harness,
  role: "host" | "device",
  options: PeerHello,
): Promise<{ reader: WsReader; ack: Record<string, unknown> }> {
  const outcome = await helloOutcome(h, role, options);
  assert.ok(outcome.ack, `hello was rejected: ${JSON.stringify(outcome.close)}`);
  return { reader: outcome.reader, ack: outcome.ack };
}

function dataFrame(fields: Record<string, unknown>): string {
  return JSON.stringify({
    v: 1,
    traceId: "data",
    ts: Date.now(),
    nonce: randomUUID(),
    role: "device",
    payload: "ciphertext-placeholder",
    cipher: { alg: "x25519+chacha20poly1305" },
    ...fields,
  });
}

function controlFrame(control: string, role: "host" | "device" = "host"): string {
  return JSON.stringify({
    v: 1,
    traceId: control,
    ts: Date.now(),
    nonce: randomUUID(),
    role,
    control,
  });
}

function devicesFrom(frame: Frame): AccountDeviceDTO[] {
  return asArray<AccountDeviceDTO>(asRecord(frame.payload).devices);
}

// ------------------------------------------------------------------- tests --

test("account: registration requires email verification before login", { timeout: 20_000 }, async () => {
  const h = await startHarness();
  try {
    const mail = await register(h, "Owner@Example.com ");
    assert.match(mail.subject, /验证/);
    assert.match(mail.text, /http:\/\/relay\.test\/verify-email\?token=/);
    assert.match(mail.html ?? "", /<html/);

    const denied = await h.api("/v1/auth/login", {
      method: "POST",
      body: { email: "owner@example.com", password: PASSWORD, deviceId: "host-1", role: "host", e2eePub: pub() },
    });
    assert.equal(denied.status, 403);
    assert.equal(errorCode(denied), "email_not_verified");

    // The HTML page verifies and consumes the token exactly once.
    await verifyFromMail(h, mail, "html");
    const replay = await h.api(`/verify-email?token=${encodeURIComponent(tokenFromMail(mail, "/verify-email"))}`);
    assert.equal(replay.status, 400);

    // Email is normalized lowercase; duplicates are rejected.
    const duplicate = await h.api("/v1/auth/register", {
      method: "POST",
      body: { email: "  owner@EXAMPLE.com", password: PASSWORD },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(errorCode(duplicate), "email_exists");

    const weak = await h.api("/v1/auth/register", {
      method: "POST",
      body: { email: "not-an-email", password: "short" },
    });
    assert.equal(weak.status, 400);
    assert.equal(errorCode(weak), "invalid_input");

    const session = await login(h, "owner@example.com", "host-1", {
      role: "host",
      label: "我的电脑",
      e2eePub: pub(),
    });
    assert.equal(session.user.emailVerified, true);
    assert.equal(session.user.email, "owner@example.com");
    assert.equal(session.devices.length, 1);
    assert.equal(session.devices[0]?.deviceId, "host-1");
    assert.equal(session.devices[0]?.role, "host");
    assert.equal(session.devices[0]?.online, false);
    assert.ok(session.accessToken.length > 20);
    assert.ok(session.deviceToken.length > 20);

    const wrongPassword = await h.api("/v1/auth/login", {
      method: "POST",
      body: {
        email: "owner@example.com",
        password: "nope-nope-nope",
        deviceId: "host-2",
        role: "host",
        e2eePub: pub(),
      },
    });
    assert.equal(wrongPassword.status, 401);
    assert.equal(errorCode(wrongPassword), "invalid_credentials");

    const missingE2ee = await h.api("/v1/auth/login", {
      method: "POST",
      body: { email: "owner@example.com", password: PASSWORD, deviceId: "host-3", role: "host" },
    });
    assert.equal(missingE2ee.status, 400);
    assert.equal(errorCode(missingE2ee), "invalid_input");

    // Anti-enumeration: unknown address still returns 200.
    const unknown = await h.api("/v1/auth/resend-verification", {
      method: "POST",
      body: { email: "nobody@example.com" },
    });
    assert.equal(unknown.status, 200);
    const forgotUnknown = await h.api("/v1/auth/password/forgot", {
      method: "POST",
      body: { email: "nobody@example.com" },
    });
    assert.equal(forgotUnknown.status, 200);

    // Unauthenticated device listing is refused.
    const unauthenticated = await h.api("/v1/devices");
    assert.equal(unauthenticated.status, 401);
  } finally {
    await h.close();
  }
});

test("account: same-account peers auto-link and cross-account traffic is isolated", { timeout: 30_000 }, async () => {
  const h = await startHarness();
  try {
    await setupUser(h, "owner@example.com");
    const hostPub1 = pub();
    const hostPub2 = pub();
    const host1 = await login(h, "owner@example.com", "host-a1", { role: "host", label: "PC 1", e2eePub: hostPub1 });
    const host2 = await login(h, "owner@example.com", "host-a2", { role: "host", label: "PC 2", e2eePub: hostPub2 });
    const phone = await login(h, "owner@example.com", "phone-1", { role: "device", label: "Pixel" });

    const wsHost1 = await openPeer(h, "host", {
      deviceId: "host-a1",
      hostId: "host-a1",
      label: "PC 1",
      e2eePub: hostPub1,
      deviceToken: host1.deviceToken,
    });
    assert.equal(wsHost1.ack.userId, host1.user.id);
    assert.equal(wsHost1.ack.hostId, "host-a1");
    const firstDevices = asArray<AccountDeviceDTO>(wsHost1.ack.accountDevices);
    assert.equal(firstDevices.length, 3);
    assert.equal(firstDevices.find((device) => device.deviceId === "host-a1")?.online, true);

    const wsHost2 = await openPeer(h, "host", {
      deviceId: "host-a2",
      hostId: "host-a2",
      label: "PC 2",
      e2eePub: hostPub2,
      deviceToken: host2.deviceToken,
    });
    // Hosts learn each other at hello without any pairing token.
    const hostPeers = asArray<{ hostId: string; online: boolean; e2eePub?: string }>(wsHost2.ack.peers);
    const peerA1 = hostPeers.find((peer) => peer.hostId === "host-a1");
    assert.ok(peerA1, "host-a1 must be in the account peer group");
    assert.equal(peerA1.online, true);
    assert.equal(peerA1.e2eePub, hostPub1);

    const wsPhone = await openPeer(h, "device", {
      deviceId: "phone-1",
      label: "Pixel",
      deviceToken: phone.deviceToken,
    });
    assert.equal(wsPhone.ack.userId, host1.user.id);
    const phoneHosts = asArray<{ id: string; online: boolean; e2eePub?: string }>(wsPhone.ack.hosts);
    assert.deepEqual(phoneHosts.map((entry) => entry.id).sort(), ["host-a1", "host-a2"]);
    assert.equal(phoneHosts.find((entry) => entry.id === "host-a1")?.e2eePub, hostPub1);

    // The phone coming online is broadcast to the already-connected hosts.
    // (Host A also received a broadcast when host B joined, so match the state.)
    const online = await wsHost1.reader.nextWhere((frame) => {
      if (asRecord(frame.payload).kind !== "account.devices.changed") return false;
      return devicesFrom(frame).some((device) => device.deviceId === "phone-1" && device.online);
    });
    const onlineDevices = devicesFrom(online);
    assert.equal(onlineDevices.length, 3);
    assert.equal(onlineDevices.find((device) => device.deviceId === "phone-1")?.online, true);

    // host ↔ host routing needs no pairing once both share the account.
    wsHost1.reader.ws.send(dataFrame({ role: "host", fromHostId: "host-a1", toHostId: "host-a2", traceId: "h2h" }));
    const delivered = await wsHost2.reader.nextTrace("h2h");
    assert.equal(delivered.traceId, "h2h");

    // device → host routing is automatic as well.
    wsPhone.reader.ws.send(dataFrame({ role: "device", hostId: "host-a2", traceId: "d2h" }));
    await wsHost2.reader.nextTrace("d2h");

    // hosts.list / peer.pair.list never leak another account's hosts.
    wsPhone.reader.ws.send(controlFrame("hosts.list", "device"));
    const listed = await wsPhone.reader.nextKind("hosts.list.result");
    assert.deepEqual(
      asArray<{ id: string }>(asRecord(listed.payload).hosts)
        .map((entry) => entry.id)
        .sort(),
      ["host-a1", "host-a2"],
    );

    wsHost1.reader.ws.send(controlFrame("peer.pair.list"));
    const paired = await wsHost1.reader.nextKind("peer.pair.list.result");
    const pairedHosts = asArray<{ hostId: string; online: boolean; e2eePub?: string }>(asRecord(paired.payload).peers);
    assert.equal(pairedHosts.length, 1);
    assert.equal(pairedHosts[0]?.hostId, "host-a2");
    assert.equal(pairedHosts[0]?.e2eePub, hostPub2);
    assert.equal(pairedHosts[0]?.online, true);

    // --- second account -------------------------------------------------
    await setupUser(h, "other@example.com");
    const otherHost = await login(h, "other@example.com", "host-b1", {
      role: "host",
      label: "Other PC",
      e2eePub: pub(),
    });
    const wsOther = await openPeer(h, "host", {
      deviceId: "host-b1",
      hostId: "host-b1",
      label: "Other PC",
      deviceToken: otherHost.deviceToken,
    });
    assert.notEqual(wsOther.ack.userId, wsHost1.ack.userId);
    assert.deepEqual(
      asArray<AccountDeviceDTO>(wsOther.ack.accountDevices).map((device) => device.deviceId),
      ["host-b1"],
    );

    wsOther.reader.ws.send(controlFrame("hosts.list"));
    const otherListed = await wsOther.reader.nextKind("hosts.list.result");
    assert.deepEqual(
      asArray<{ id: string }>(asRecord(otherListed.payload).hosts).map((entry) => entry.id),
      ["host-b1"],
    );

    // Cross-account routing closes the sender with 4002 and never delivers.
    wsHost1.reader.ws.send(dataFrame({ role: "host", fromHostId: "host-a1", toHostId: "host-b1", traceId: "cross" }));
    const crossClose = await wsHost1.reader.closed();
    assert.equal(crossClose.code, 4002);
    assert.match(crossClose.reason, /cross-account/);

    // A deviceId owned by account A cannot be claimed by account B.
    const conflict = await h.api("/v1/auth/login", {
      method: "POST",
      body: { email: "other@example.com", password: PASSWORD, deviceId: "phone-1", role: "device" },
    });
    assert.equal(conflict.status, 409);
    assert.equal(errorCode(conflict), "device_id_conflict");

    for (const reader of [wsHost2.reader, wsPhone.reader, wsOther.reader]) {
      if (!reader.isClosed) reader.ws.close();
    }
  } finally {
    await h.close();
  }
});

test("account: revoking a device closes its socket with 4003 and broadcasts", { timeout: 20_000 }, async () => {
  const h = await startHarness();
  try {
    await setupUser(h, "revoke@example.com");
    const host = await login(h, "revoke@example.com", "host-r1", { role: "host", e2eePub: pub() });
    const phone = await login(h, "revoke@example.com", "phone-r1", { role: "device", label: "Phone" });

    const wsHost = await openPeer(h, "host", {
      deviceId: "host-r1",
      hostId: "host-r1",
      deviceToken: host.deviceToken,
    });
    const wsPhone = await openPeer(h, "device", { deviceId: "phone-r1", deviceToken: phone.deviceToken });

    const devices = await h.api("/v1/devices", { token: host.accessToken });
    assert.equal(devices.status, 200);
    assert.equal(asArray<AccountDeviceDTO>(devices.body.devices).length, 2);

    const revoked = await h.api("/v1/devices/phone-r1", { method: "DELETE", token: host.accessToken });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.revoked, true);

    const closed = await wsPhone.reader.closed();
    assert.equal(closed.code, 4003);
    assert.match(closed.reason, /device revoked/);

    const changed = await wsHost.reader.nextWhere((frame) => {
      if (asRecord(frame.payload).kind !== "account.devices.changed") return false;
      return devicesFrom(frame).length === 1;
    });
    assert.deepEqual(
      devicesFrom(changed).map((device) => device.deviceId),
      ["host-r1"],
    );

    // The revoked deviceToken is terminal: reconnect is refused with 4003.
    const retry = await helloOutcome(h, "device", {
      deviceId: "phone-r1",
      deviceToken: phone.deviceToken,
    });
    assert.equal(retry.close?.code, 4003);
    assert.match(retry.close?.reason ?? "", /device revoked/);

    // A device belonging to nobody (or another account) is a 404.
    const missing = await h.api("/v1/devices/nope", { method: "DELETE", token: host.accessToken });
    assert.equal(missing.status, 404);
    assert.equal(errorCode(missing), "device_not_found");

    if (!wsHost.reader.isClosed) wsHost.reader.ws.close();
  } finally {
    await h.close();
  }
});

test("account: password reset revokes every device, session and socket", { timeout: 25_000 }, async () => {
  const h = await startHarness();
  try {
    await setupUser(h, "reset@example.com");
    const host = await login(h, "reset@example.com", "host-x1", { role: "host", e2eePub: pub() });
    const phone = await login(h, "reset@example.com", "phone-x1", { role: "device" });
    const wsHost = await openPeer(h, "host", {
      deviceId: "host-x1",
      hostId: "host-x1",
      deviceToken: host.deviceToken,
    });
    const wsPhone = await openPeer(h, "device", { deviceId: "phone-x1", deviceToken: phone.deviceToken });

    const forgot = await h.api("/v1/auth/password/forgot", {
      method: "POST",
      body: { email: "reset@example.com" },
    });
    assert.equal(forgot.status, 200);
    const resetToken = tokenFromMail(lastMailTo(h, "reset@example.com"), "/reset-password");

    const weak = await h.api("/v1/auth/password/reset", {
      method: "POST",
      body: { token: resetToken, newPassword: "short" },
    });
    assert.equal(weak.status, 400);
    assert.equal(errorCode(weak), "invalid_input");

    const reset = await h.api("/v1/auth/password/reset", {
      method: "POST",
      body: { token: resetToken, newPassword: NEW_PASSWORD },
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));

    assert.equal((await wsHost.reader.closed()).code, 4003);
    assert.match((await wsPhone.reader.closed()).reason, /password reset/);

    // Access token, refresh token and the old password are all dead.
    const devices = await h.api("/v1/devices", { token: host.accessToken });
    assert.equal(devices.status, 401);
    const refresh = await h.api("/v1/auth/refresh", {
      method: "POST",
      body: { refreshToken: host.refreshToken },
    });
    assert.equal(refresh.status, 401);
    assert.equal(errorCode(refresh), "invalid_refresh_token");

    const oldPassword = await h.api("/v1/auth/login", {
      method: "POST",
      body: { email: "reset@example.com", password: PASSWORD, deviceId: "host-x1", role: "host", e2eePub: pub() },
    });
    assert.equal(oldPassword.status, 401);

    // The reused token cannot reset again.
    const replay = await h.api("/v1/auth/password/reset", {
      method: "POST",
      body: { token: resetToken, newPassword: "another-password-1" },
    });
    assert.equal(replay.status, 400);
    assert.equal(errorCode(replay), "invalid_token");

    // New password works and the device list restarted from zero.
    const relogin = await login(h, "reset@example.com", "host-x1", {
      password: NEW_PASSWORD,
      role: "host",
      e2eePub: pub(),
    });
    assert.equal(relogin.devices.length, 1);
    assert.equal(relogin.devices[0]?.deviceId, "host-x1");
  } finally {
    await h.close();
  }
});

test("account: logout closes the socket and wipes the device token", { timeout: 20_000 }, async () => {
  const h = await startHarness();
  try {
    await setupUser(h, "logout@example.com");
    const host = await login(h, "logout@example.com", "host-l1", { role: "host", e2eePub: pub() });
    const wsHost = await openPeer(h, "host", {
      deviceId: "host-l1",
      hostId: "host-l1",
      deviceToken: host.deviceToken,
    });

    const logout = await h.api("/v1/auth/logout", { method: "POST", token: host.accessToken });
    assert.equal(logout.status, 200);
    const closed = await wsHost.reader.closed();
    assert.equal(closed.code, 4003);
    assert.match(closed.reason, /logged out/);

    const retry = await helloOutcome(h, "host", {
      deviceId: "host-l1",
      hostId: "host-l1",
      deviceToken: host.deviceToken,
    });
    assert.equal(retry.close?.code, 4003);
    assert.match(retry.close?.reason ?? "", /account auth failed/);

    const refresh = await h.api("/v1/auth/refresh", {
      method: "POST",
      body: { refreshToken: host.refreshToken },
    });
    assert.equal(refresh.status, 401);

    // Logging back in mints a fresh deviceToken.
    const again = await login(h, "logout@example.com", "host-l1", { role: "host", e2eePub: pub() });
    assert.notEqual(again.deviceToken, host.deviceToken);
  } finally {
    await h.close();
  }
});

test("account: deleting the account removes users, devices and sessions", { timeout: 20_000 }, async () => {
  const h = await startHarness();
  try {
    await setupUser(h, "delete@example.com");
    const host = await login(h, "delete@example.com", "host-d1", { role: "host", e2eePub: pub() });
    const wsHost = await openPeer(h, "host", {
      deviceId: "host-d1",
      hostId: "host-d1",
      deviceToken: host.deviceToken,
    });
    assert.deepEqual(h.store.stats(), { users: 1, devices: 1, sessions: 1 });

    const wrong = await h.api("/v1/account", {
      method: "DELETE",
      token: host.accessToken,
      body: { password: "not-my-password" },
    });
    assert.equal(wrong.status, 401);
    assert.equal(errorCode(wrong), "invalid_credentials");

    const deleted = await h.api("/v1/account", {
      method: "DELETE",
      token: host.accessToken,
      body: { password: PASSWORD },
    });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    const closed = await wsHost.reader.closed();
    assert.equal(closed.code, 4003);
    assert.match(closed.reason, /account deleted/);

    assert.deepEqual(h.store.stats(), { users: 0, devices: 0, sessions: 0 });
    const loginAfter = await h.api("/v1/auth/login", {
      method: "POST",
      body: { email: "delete@example.com", password: PASSWORD, deviceId: "host-d1", role: "host", e2eePub: pub() },
    });
    assert.equal(loginAfter.status, 401);
    assert.equal(errorCode(loginAfter), "invalid_credentials");

    // Everything was cleaned up: the address can register again.
    const mail = await register(h, "delete@example.com");
    assert.match(mail.subject, /验证/);
  } finally {
    await h.close();
  }
});

test("account: device limit, auth requirement and legacy pairing coexistence", { timeout: 25_000 }, async () => {
  const h = await startHarness({ maxDevicesPerUser: 2, authRequired: true });
  try {
    await setupUser(h, "limit@example.com");
    await login(h, "limit@example.com", "host-1", { role: "host", e2eePub: pub() });
    await login(h, "limit@example.com", "device-1", { role: "device" });
    const third = await h.api("/v1/auth/login", {
      method: "POST",
      body: { email: "limit@example.com", password: PASSWORD, deviceId: "device-2", role: "device" },
    });
    assert.equal(third.status, 409);
    assert.equal(errorCode(third), "device_limit_reached");

    // authRequired: a hello without auth.deviceToken is refused (4003).
    const anonymous = await helloOutcome(h, "host", { hostId: "legacy-host" });
    assert.equal(anonymous.close?.code, 4003);
    assert.match(anonymous.close?.reason ?? "", /account auth required/);
  } finally {
    await h.close();
  }

  // authEnabled but authRequired=false: legacy pairing/custom clients still work.
  const legacy = await startHarness({ authRequired: false });
  try {
    const host = await helloOutcome(legacy, "host", { hostId: "legacy-host", e2eePub: pub() });
    assert.ok(host.ack, `legacy host should still connect: ${JSON.stringify(host.close)}`);
    const device = await helloOutcome(legacy, "device", { deviceId: "legacy-phone" });
    assert.ok(device.ack, `legacy device should still connect: ${JSON.stringify(device.close)}`);
    if (!host.reader.isClosed) host.reader.ws.close();
    if (!device.reader.isClosed) device.reader.ws.close();
  } finally {
    await legacy.close();
  }
});

test("account: rate limits and body size caps", { timeout: 15_000 }, async () => {
  const h = await startHarness(
    {},
    { rateLimits: { ip: { max: 1_000, windowMs: 60_000 }, email: { max: 2, windowMs: 60_000 } } },
  );
  try {
    const first = await h.api("/v1/auth/resend-verification", { method: "POST", body: { email: "rate@example.com" } });
    const second = await h.api("/v1/auth/resend-verification", { method: "POST", body: { email: "rate@example.com" } });
    const third = await h.api("/v1/auth/resend-verification", { method: "POST", body: { email: "rate@example.com" } });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
    assert.equal(errorCode(third), "rate_limited");

    const huge = await h.api("/v1/auth/login", {
      method: "POST",
      rawBody: JSON.stringify({ email: "big@example.com", password: "x".repeat(80 * 1024) }),
    });
    assert.equal(huge.status, 413);
    assert.equal(errorCode(huge), "payload_too_large");

    const malformed = await h.api("/v1/auth/login", { method: "POST", rawBody: "{not json" });
    assert.equal(malformed.status, 400);
    assert.equal(errorCode(malformed), "invalid_input");
  } finally {
    await h.close();
  }
});

test("account store: scrypt hashing and token hygiene", () => {
  const store = new AccountStore();
  try {
    const created = store.createUser({ email: "Hash@Example.com", password: "sup3r-secret-pw" });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(created.user.email, "hash@example.com");
    assert.equal(created.user.emailVerified, false);

    const row = store.findUserByEmail("hash@example.com");
    assert.ok(row);
    assert.match(row.passwordHash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    assert.equal(row.passwordHash.includes("sup3r-secret-pw"), false);
    assert.equal(store.verifyUserPassword(row.id, "sup3r-secret-pw"), true);
    assert.equal(store.verifyUserPassword(row.id, "sup3r-secret-pW"), false);

    // Duplicate registration is rejected case-insensitively.
    const duplicate = store.createUser({ email: "hash@example.com", password: "another-password" });
    assert.equal(duplicate.ok, false);
    if (!duplicate.ok) assert.equal(duplicate.code, "email_exists");

    // Email tokens are single-use.
    const issued = store.issueEmailToken(row.id, "verify", 60_000);
    assert.equal(store.peekEmailToken(issued.token, "verify").ok, true);
    assert.equal(store.consumeEmailToken(issued.token, "verify").ok, true);
    assert.equal(store.consumeEmailToken(issued.token, "verify").ok, false);
    assert.equal(store.consumeEmailToken("not-a-token", "verify").ok, false);

    // A fresh token supersedes the previous unconsumed one.
    const older = store.issueEmailToken(row.id, "reset", 60_000);
    const newer = store.issueEmailToken(row.id, "reset", 60_000);
    assert.equal(store.consumeEmailToken(older.token, "reset").ok, false);
    assert.equal(store.consumeEmailToken(newer.token, "reset").ok, true);
  } finally {
    store.close();
  }
});

test("registry: account isolation, same-account routing and closePeers", () => {
  const config = testConfig();
  const audit = new AuditLog();
  const registry = new ConnectionRegistry(config, audit);
  const closed: { id: string; code: number; reason: string }[] = [];
  const makePeer = (id: string, role: "host" | "device", userId?: string): PeerMeta => ({
    id,
    role,
    ...(userId ? { userId } : {}),
    protocolVersion: 1,
    connectedAt: Date.now(),
    send: () => {},
    close: (code, reason) => closed.push({ id, code, reason }),
  });

  const a1 = makePeer("a1", "host", "user-a");
  const a2 = makePeer("a2", "host", "user-a");
  const aPhone = makePeer("a-phone", "device", "user-a");
  const b1 = makePeer("b1", "host", "user-b");
  const legacyHost = makePeer("legacy", "host");
  for (const peer of [a1, a2, aPhone, b1, legacyHost]) registry.register(peer);

  // Same-account host ↔ host is allowed without any pairing.
  assert.equal(registry.route(a1, "a2").ok, true);
  // Same-account device ↔ host is allowed both directions.
  assert.equal(registry.route(aPhone, "a1").ok, true);
  assert.equal(registry.route(a1, "a-phone").ok, true);
  // Cross-account is always denied, and so is a legacy peer reaching an account.
  const cross = registry.route(a1, "b1");
  assert.equal(cross.ok, false);
  assert.equal(cross.code, 4002);
  assert.match(cross.reason ?? "", /cross-account/);
  const legacyToAccount = registry.route(legacyHost, "a1");
  assert.equal(legacyToAccount.ok, false);
  assert.equal(legacyToAccount.code, 4002);
  // Devices never route to devices.
  const deviceToDevice = registry.route(aPhone, "a-phone");
  assert.equal(deviceToDevice.ok, false);

  assert.deepEqual(
    registry
      .onlinePeersOfUser("user-a")
      .map((peer) => peer.id)
      .sort(),
    ["a-phone", "a1", "a2"],
  );
  assert.equal(registry.onlinePeersOfUser("user-b").length, 1);

  assert.equal(registry.closePeers(["a1", "a2", "missing"], 4003, "password reset"), 2);
  assert.deepEqual(closed.map((entry) => entry.id).sort(), ["a1", "a2"]);
  assert.equal(registry.get("a1"), undefined);
  assert.deepEqual(
    registry.onlinePeersOfUser("user-a").map((peer) => peer.id),
    ["a-phone"],
  );
});

// ------------------------------------------------------------------ mailer --

test("mailer: templates, mock transport and envelope", async () => {
  const sent: { message: MailMessage; from: string }[] = [];
  const mailer = new Mailer({
    transport: async (message, envelope) => {
      sent.push({ message, from: envelope.from });
    },
    smtp: { host: "smtp.example.com", port: 465, secure: true, from: "no-reply@example.com" },
    publicBaseUrl: "https://relay.example.com/",
  });
  assert.equal(mailer.enabled, true);

  await mailer.sendVerificationEmail("user@example.com", { token: "verify-token-1" });
  const verification = sent[0]?.message;
  assert.ok(verification);
  assert.equal(verification.to, "user@example.com");
  assert.match(verification.subject, /验证/);
  assert.match(verification.text, /https:\/\/relay\.example\.com\/verify-email\?token=verify-token-1/);
  assert.match(verification.text, /verify-token-1/);
  assert.match(verification.html ?? "", /<html/);
  assert.match(verification.html ?? "", /verify-email\?token=verify-token-1/);
  assert.equal(sent[0]?.from, "no-reply@example.com");

  await mailer.sendPasswordResetEmail("user@example.com", { token: "reset-token-2" });
  const reset = sent[1]?.message;
  assert.ok(reset);
  assert.match(reset.subject, /重置/);
  assert.match(reset.text, /reset-token-2/);
  assert.match(reset.text, /https:\/\/relay\.example\.com\/reset-password\?token=reset-token-2/);

  await mailer.sendNewDeviceAlertEmail("user@example.com", {
    deviceId: "host-abc",
    role: "host",
    label: "MacBook <Air>",
    at: 0,
  });
  const alert = sent[2]?.message;
  assert.ok(alert);
  assert.match(alert.subject, /新设备/);
  assert.match(alert.text, /host-abc/);
  assert.match(alert.text, /MacBook <Air>/);
  // HTML escaping keeps injected markup inert.
  assert.match(alert.html ?? "", /MacBook &lt;Air&gt;/);
  assert.match(alert.html ?? "", /reset-password/);

  // A mailer without SMTP config (and no injected transport) is disabled.
  const disabled = new Mailer();
  assert.equal(disabled.enabled, false);
  await assert.rejects(() => disabled.sendMail({ to: "user@example.com", subject: "s", text: "t" }), /not configured/);
});

test("mailer: MIME builder encodes UTF-8, alternates parts and dot-stuffs", () => {
  const mime = buildMimeMessage(
    { to: "user@example.com", subject: "验证你的账号", text: ".dot line\nsecond line", html: "<p>hi</p>" },
    { from: "no-reply@example.com", fromName: "Pi Desktop" },
  );
  assert.match(mime, /Subject: =\?UTF-8\?B\?/);
  assert.match(mime, /multipart\/alternative; boundary="/);
  assert.match(mime, /Content-Type: text\/plain; charset=utf-8/);
  assert.match(mime, /Content-Type: text\/html; charset=utf-8/);
  assert.match(mime, /Content-Transfer-Encoding: base64/);
  assert.match(mime, /MIME-Version: 1\.0/);
  // Bodies are base64, so no raw CJK bytes leak into the DATA stream.
  assert.equal(mime.includes("验证你的账号"), false);
  assert.equal(dotStuff(".a\nb\r\n.c"), "..a\r\nb\r\n..c");
});

test("mailer: SMTP client speaks EHLO and rejects a server without STARTTLS", async () => {
  const transcripts: string[] = [];
  const server = createNetServer((socket) => {
    socket.on("error", () => undefined);
    socket.write("220 fake ESMTP ready\r\n");
    socket.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      transcripts.push(text);
      if (/^EHLO/i.test(text)) socket.write("250-fake-hello\r\n".replace("-", " "));
      else if (/^QUIT/i.test(text)) socket.end("221 bye\r\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const mailer = new Mailer({
    smtp: { host: "127.0.0.1", port, secure: false, from: "no-reply@example.com" },
    timeoutMs: 2_000,
  });
  try {
    await assert.rejects(() => mailer.sendMail({ to: "user@example.com", subject: "s", text: "t" }), /STARTTLS/);
    assert.ok(
      transcripts.some((entry) => /^EHLO /m.test(entry)),
      "the client must greet with EHLO before deciding on STARTTLS",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("mailer: parses display-name SMTP_FROM into bare envelope address", async () => {
  assert.deepEqual(parseFromAddress("Pi Agent Desktop <sender@example.com>"), {
    from: "sender@example.com",
    fromName: "Pi Agent Desktop",
  });
  assert.deepEqual(parseFromAddress('"Quoted Name" <sender@example.com>'), {
    from: "sender@example.com",
    fromName: "Quoted Name",
  });
  assert.deepEqual(parseFromAddress("<sender@example.com>"), { from: "sender@example.com" });
  assert.deepEqual(parseFromAddress("sender@example.com"), { from: "sender@example.com" });

  let capturedEnvelope: { from: string; fromName?: string } | undefined;
  const mailer = new Mailer({
    smtp: { host: "smtp.example.com", port: 465, secure: true, from: "Pi Agent Desktop <sender@example.com>" },
    transport: async (_msg, env) => {
      capturedEnvelope = env;
    },
  });
  await mailer.sendMail({ to: "user@example.com", subject: "test", text: "body" });
  assert.deepEqual(capturedEnvelope, { from: "sender@example.com", fromName: "Pi Agent Desktop" });
});

test("auth: register rolls back the unverified user when sending the email fails", async () => {
  const h = await startHarness();
  const originalSend = h.mailer.sendVerificationEmail.bind(h.mailer);
  let failMail = true;
  h.mailer.sendVerificationEmail = async (to, input) => {
    if (failMail) throw new Error("smtp down");
    await originalSend(to, input);
  };
  try {
    const first = await h.api("/v1/auth/register", {
      method: "POST",
      body: { email: "retry@example.com", password: PASSWORD },
    });
    assert.equal(first.status, 503);
    assert.equal(h.store.findUserByEmail("retry@example.com"), undefined);

    failMail = false;
    const second = await h.api("/v1/auth/register", {
      method: "POST",
      body: { email: "retry@example.com", password: PASSWORD },
    });
    assert.equal(second.status, 201);
  } finally {
    await h.close();
  }
});
