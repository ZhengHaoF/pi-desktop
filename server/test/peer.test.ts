/**
 * Peer group (host ↔ host) relay tests: bidirectional pairing, same-role routing
 * gate, identity binding and revocation. Ciphertext is not verified here (the
 * relay is zero-knowledge); frames are header-accurate stand-ins.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { RelayHub } from "../src/hub.ts";
import { PairingService } from "../src/pairing.ts";
import { AuditLog } from "../src/audit.ts";
import type { RelayConfig } from "../src/config.ts";

function testConfig(overrides: Partial<RelayConfig> = {}): RelayConfig {
  const base: RelayConfig = {
    port: 0,
    cipherRequired: false,
    pairingRequired: false,
    replayWindowMs: 120_000,
    rateLimitMax: 1_000,
    rateLimitWindowMs: 60_000,
    pairingTtlMs: 60_000,
    pairingMaxAttempts: 3,
    heartbeatIntervalMs: 60_000,
    // Transfer machinery is not exercised here but RelayConfig is total.
    transferDir: "",
    transferMaxBytes: 1024,
    transferQuotaBytes: 1024,
    transferTtlMs: 10_000,
    transferUploadIdleMs: 1_000,
  };
  // Object.assign keeps `overrides` optional-only: a spread of Partial<T>
  // would widen every required field to `T | undefined`.
  return Object.assign(base, overrides);
}

interface Started {
  url: string;
  close: () => Promise<void>;
  hub: RelayHub;
}

async function startRelay(config: RelayConfig = testConfig()): Promise<Started> {
  const hub = new RelayHub(config);
  const httpServer = createServer();
  httpServer.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `ws://127.0.0.1:${port}/ws`,
    hub,
    close: () =>
      new Promise<void>((resolve) => {
        for (const peer of [...hub.registry.onlineHosts(), ...hub.registry.onlineDevices()]) {
          peer.close(1000, "shutdown");
        }
        httpServer.closeAllConnections();
        httpServer.close(() => resolve());
        setTimeout(resolve, 500).unref();
      }),
  };
}

function connect(url: string, role: "host" | "device"): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}?role=${role}`);
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

function nextMessage(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    ws.once("message", (data: Buffer) => resolve(data.toString("utf8")));
    ws.once("close", (code, reason) => reject(new Error(`closed ${code} ${String(reason)}`)));
  });
}

function nextClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once("close", (code, reason) => resolve({ code, reason: String(reason) }));
  });
}

function hostHello(hostId: string, label: string): string {
  return JSON.stringify({
    v: 1,
    traceId: "hello",
    ts: Date.now(),
    nonce: `hello-${hostId}`,
    role: "host",
    payload: { kind: "hello", protocolVersion: 1, appVersion: "0.1.0", hostId, label, auth: {} },
  });
}

function control(control: string, payload: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    traceId: control,
    ts: Date.now(),
    nonce: `${control}-${Math.random().toString(16).slice(2)}`,
    role: "host",
    control,
    payload,
    ...extra,
  });
}

function peerFrame(fromHostId: string, toHostId: string, payload: unknown, traceId = "peer"): string {
  return JSON.stringify({
    v: 1,
    traceId,
    ts: Date.now(),
    nonce: `${traceId}-${Math.random().toString(16).slice(2)}`,
    role: "peer",
    fromHostId,
    toHostId,
    payload,
  });
}

interface HelloAck {
  payload: { peers?: { hostId: string; online: boolean; e2eePub?: string }[]; hostId?: string; userId?: string };
}

async function helloHost(url: string, hostId: string, label = hostId): Promise<{ ws: WebSocket; ack: HelloAck }> {
  const ws = await connect(url, "host");
  await ws.send(hostHello(hostId, label));
  const ack = JSON.parse(await nextMessage(ws));
  return { ws, ack };
}

/** Mints a token on A and submits it from B, leaving the pair bound. */
async function pairHosts(a: WebSocket, b: WebSocket): Promise<void> {
  await a.send(control("peer.pair.create"));
  const created = JSON.parse(await nextMessage(a));
  assert.equal(created.payload.kind, "peer.pair.create.result");
  await b.send(control("peer.pair.submit", { token: created.payload.token }));
  const submitted = JSON.parse(await nextMessage(b));
  assert.equal(submitted.payload.ok, true);
}

test("peer: same-role routing is denied before any pairing", { timeout: 10000 }, async () => {
  const relay = await startRelay();
  try {
    const a = await helloHost(relay.url, "host-a");
    const b = await helloHost(relay.url, "host-b");
    const closed = nextClose(a.ws);
    await a.ws.send(peerFrame("host-a", "host-b", { kind: "request", id: "r1", method: "peer.ping", params: null }));
    const decision = await closed;
    assert.equal(decision.code, 4002);
    assert.match(decision.reason, /same-role routing denied/);
    b.ws.close();
  } finally {
    await relay.close();
  }
});

test("peer: bidirectional pairing then host↔host frames round-trip", { timeout: 10000 }, async () => {
  const relay = await startRelay();
  try {
    const a = await helloHost(relay.url, "host-a", "PC-A");
    const b = await helloHost(relay.url, "host-b", "PC-B");
    await pairHosts(a.ws, b.ws);

    // A → B
    const atB = nextMessage(b.ws);
    await a.ws.send(peerFrame("host-a", "host-b", { kind: "request", id: "p1", method: "peer.ping", params: null }));
    const request = JSON.parse(await atB);
    assert.equal(request.fromHostId, "host-a");
    assert.equal(request.payload.method, "peer.ping");

    // B → A
    const atA = nextMessage(a.ws);
    await b.ws.send(peerFrame("host-b", "host-a", { kind: "response", id: "p1", ok: true, result: { pong: true } }));
    const response = JSON.parse(await atA);
    assert.equal(response.payload.result.pong, true);

    // Each host sees the other in its peer list, with a live flag.
    await a.ws.send(control("peer.pair.list"));
    const listed = JSON.parse(await nextMessage(a.ws));
    const peers = listed.payload.peers as Array<{ hostId: string; online: boolean }>;
    assert.equal(peers.length, 1);
    assert.equal(peers[0]?.hostId, "host-b");
    assert.equal(peers[0]?.online, true);

    // hello_ack is minted at connect time, so a host that joined later sees the
    // group on its next reconnect rather than in this ack.
    assert.deepEqual(b.ack.payload.peers ?? [], []);

    a.ws.close();
    b.ws.close();
  } finally {
    await relay.close();
  }
});

test("peer: a host cannot pair with itself, and tokens are single-use", { timeout: 10000 }, async () => {
  const relay = await startRelay();
  try {
    const a = await helloHost(relay.url, "host-a");
    const b = await helloHost(relay.url, "host-b");

    await a.ws.send(control("peer.pair.create"));
    const created = JSON.parse(await nextMessage(a.ws));

    await a.ws.send(control("peer.pair.submit", { token: created.payload.token }));
    const self = JSON.parse(await nextMessage(a.ws));
    assert.equal(self.payload.ok, false);
    assert.match(String(self.payload.reason), /itself/);

    await b.ws.send(control("peer.pair.submit", { token: created.payload.token }));
    const first = JSON.parse(await nextMessage(b.ws));
    assert.equal(first.payload.ok, true);

    const c = await helloHost(relay.url, "host-c");
    await c.ws.send(control("peer.pair.submit", { token: created.payload.token }));
    const replay = JSON.parse(await nextMessage(c.ws));
    assert.equal(replay.payload.ok, false);
    assert.match(String(replay.payload.reason), /consumed/);

    a.ws.close();
    b.ws.close();
    c.ws.close();
  } finally {
    await relay.close();
  }
});

test("peer: sender identity must match its connection", { timeout: 10000 }, async () => {
  const relay = await startRelay();
  try {
    const a = await helloHost(relay.url, "host-a");
    const b = await helloHost(relay.url, "host-b");
    await pairHosts(a.ws, b.ws);

    const closed = nextClose(a.ws);
    // A claims to be C while connected as A.
    await a.ws.send(peerFrame("host-c", "host-b", { kind: "request", id: "x", method: "peer.ping", params: null }));
    const decision = await closed;
    assert.equal(decision.code, 4002);
    assert.match(decision.reason, /peer identity mismatch/);
    b.ws.close();
  } finally {
    await relay.close();
  }
});

test("peer: revoking drops the live channel and future routing", { timeout: 10000 }, async () => {
  const relay = await startRelay();
  try {
    const a = await helloHost(relay.url, "host-a");
    const b = await helloHost(relay.url, "host-b");
    await pairHosts(a.ws, b.ws);

    const bClosed = nextClose(b.ws);
    await a.ws.send(control("peer.pair.revoke", { peerHostId: "host-b" }));
    const revoked = JSON.parse(await nextMessage(a.ws));
    assert.equal(revoked.payload.revoked, true);
    const closed = await bClosed;
    assert.equal(closed.code, 4003);

    // B reconnects with the same id; routing must stay denied.
    const b2 = await helloHost(relay.url, "host-b");
    assert.equal((b2.ack.payload.peers ?? []).length, 0);
    const aClosed = nextClose(a.ws);
    await a.ws.send(peerFrame("host-a", "host-b", { kind: "request", id: "y", method: "peer.ping", params: null }));
    assert.equal((await aClosed).code, 4002);
    b2.ws.close();
  } finally {
    await relay.close();
  }
});

test("peer: only hosts may mint or join peer groups", { timeout: 10000 }, async () => {
  const relay = await startRelay();
  try {
    const device = await connect(relay.url, "device");
    await device.send(
      JSON.stringify({
        v: 1,
        traceId: "d1",
        ts: Date.now(),
        nonce: "d1",
        role: "device",
        deviceId: "device-1",
        payload: { kind: "hello", protocolVersion: 1, appVersion: "0.1.0", auth: {} },
      }),
    );
    await nextMessage(device);
    const closed = nextClose(device);
    await device.send(
      JSON.stringify({
        v: 1,
        traceId: "c",
        ts: Date.now(),
        nonce: "c",
        role: "device",
        control: "peer.pair.create",
        payload: {},
      }),
    );
    assert.equal((await closed).code, 4002);
  } finally {
    await relay.close();
  }
});

test("peer: bindings survive a relay restart through the state file", { timeout: 10000 }, async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-state-"));
  const statePath = path.join(directory, "relay-state.json");
  const config = testConfig({ statePath });
  const relay = await startRelay(config);
  try {
    const a = await helloHost(relay.url, "host-a");
    const b = await helloHost(relay.url, "host-b");
    await pairHosts(a.ws, b.ws);
    a.ws.close();
    b.ws.close();
  } finally {
    await relay.close();
  }
  try {
    const audit = new AuditLog();
    const reloaded = new PairingService(config, audit);
    assert.equal(reloaded.isPeer("host-a", "host-b"), true);
    // Symmetric: order never matters.
    assert.equal(reloaded.isPeer("host-b", "host-a"), true);
    assert.equal(reloaded.isPeer("host-a", "host-c"), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
