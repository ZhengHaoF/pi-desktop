/**
 * Controller wiring: main forwards `peer` into the agent-host child, and the
 * controller must keep it and hand it to the gateway. A dropped field would
 * leave the gateway in phone-only mode with no diagnostic, so this test drives
 * a sealed peer frame through the whole controller→gateway→peer-service path.
 */
import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..", "..");
const srcRoot = path.resolve(import.meta.dirname, "..");

let modulePromise;
async function loadModule() {
  if (modulePromise) return modulePromise;
  modulePromise = importTestBundle(
    "src-agent-host-controller-peer",
    {
      packages: "external",
      absWorkingDir: root,
      stdin: {
        contents:
          'export { RemoteControlController } from "./remote/controller.ts";\n' +
          'export * as cipher from "./remote/cipher.ts";\n' +
          'export { createRpcServer } from "../contract/rpc.ts";\n',
        resolveDir: srcRoot,
        loader: "ts",
      },
    },
    { projectRoot: root },
  );
  return modulePromise;
}

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.listeners = new Map();
  }

  on(event, listener) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    // The gateway registers handlers right after connect() resolves; open on
    // the next tick so the hello frame is actually produced.
    if (event === "open") setTimeout(() => listener(), 5);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    for (const listener of this.listeners.get("close") ?? []) listener(1000, Buffer.from("closed"));
  }

  deliver(envelope) {
    for (const listener of this.listeners.get("message") ?? []) listener(JSON.stringify(envelope));
  }

  frames() {
    return this.sent.map((raw) => JSON.parse(raw));
  }
}

function waitForStatus(statuses, wanted, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`status ${wanted} not reached: ${statuses.join(",")}`)), timeoutMs);
    statuses.onStatus = (status) => {
      if (status.state !== wanted) return;
      clearTimeout(timer);
      resolve(status);
    };
  });
}

test("controller: peer plane survives main→host forwarding and serves a sealed read", async (t) => {
  const mod = await loadModule();
  const a = mod.cipher.generateKeyPair();
  const b = mod.cipher.generateKeyPair();
  const bKeys = mod.cipher.restoreKeyPair(b.publicKey, b.privateKey);
  const directory = mkdtempSync(path.join(tmpdir(), "pi-controller-peer-"));
  const file = path.join(directory, "backend.md");
  writeFileSync(file, "controller wiring works");

  const rpcServer = mod.createRpcServer();
  rpcServer.handle({ "system.runningCount": () => ({ count: 1, sessionIds: [] }) });
  const server = {
    attachPort: (port) => rpcServer.attachPort(port),
    detachPort: (port) => rpcServer.detachPort(port),
  };

  const statuses = [];
  const logs = [];
  const sockets = [];
  class RecordingSocket extends FakeWebSocket {
    constructor(url) {
      super(url);
      sockets.push(this);
    }
  }

  const controller = new mod.RemoteControlController(
    {
      server,
      postStatus: (status) => {
        statuses.push(status.state);
        statuses.onStatus?.(status);
      },
      log: (line) => logs.push(line),
    },
    { require: () => RecordingSocket, reconnectMs: 50, statusPollMs: 20 },
  );

  const readyPromise = waitForStatus(statuses, "ready");
  controller.applyConfig({
    enabled: true,
    relayUrl: "ws://relay.test/ws",
    mode: "custom",
    hostId: "host-a",
    name: "PC-A",
    e2eePublicKey: a.publicKey,
    e2eePrivateKey: a.privateKey,
    peer: {
      peers: [{ hostId: "host-b", e2eePublicKey: b.publicKey }],
      roots: [directory],
    },
  });
  t.after(() => {
    controller.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
  await readyPromise;

  assert.ok(
    logs.some((line) => line.includes("peer plane on peers=1")),
    `controller must report the peer plane as enabled: ${logs.join(" | ")}`,
  );

  const socket = sockets.at(-1);
  const header = {
    v: 1,
    traceId: "t-peer-1",
    ts: Date.now(),
    nonce: "n-peer-1",
    role: "peer",
    fromHostId: "host-b",
    toHostId: "host-a",
  };
  const seal = mod.cipher.sealPeerContext(bKeys.privateKey, b.publicKey, a.publicKey);
  const parts = seal.encrypt(
    JSON.stringify({ kind: "request", id: "q-controller", method: "peer.fs.read", params: { path: file } }),
    header,
  );
  socket.deliver({ ...header, e2eePub: parts.e2eePub, cipher: parts.cipher, payload: parts.payload });
  await new Promise((resolve) => setTimeout(resolve, 80));

  const outgoing = socket.frames().filter((frame) => frame.toHostId === "host-b");
  assert.equal(outgoing.length, 1, "controller-powered gateway must answer the peer");
  const open = mod.cipher.openPeerContext(bKeys.privateKey, b.publicKey, a.publicKey);
  const response = JSON.parse(
    open.decrypt(outgoing[0].cipher, outgoing[0].payload, {
      v: outgoing[0].v,
      traceId: outgoing[0].traceId,
      ts: outgoing[0].ts,
      nonce: outgoing[0].nonce,
      role: outgoing[0].role,
      fromHostId: outgoing[0].fromHostId,
      toHostId: outgoing[0].toHostId,
    }),
  );
  assert.equal(response.ok, true);
  assert.equal(response.result.content, "controller wiring works");
});

test("controller: peer pairing codes, directory listing, fingerprint and revoke go through one channel", async (t) => {
  const mod = await loadModule();
  const a = mod.cipher.generateKeyPair();
  const b = mod.cipher.generateKeyPair();
  const c = mod.cipher.generateKeyPair();
  const rpcServer = mod.createRpcServer();
  rpcServer.handle({ "system.runningCount": () => ({ count: 1, sessionIds: [] }) });
  const server = {
    attachPort: (port) => rpcServer.attachPort(port),
    detachPort: (port) => rpcServer.detachPort(port),
  };

  const statuses = [];
  const sockets = [];
  class RecordingSocket extends FakeWebSocket {
    constructor(url) {
      super(url);
      sockets.push(this);
    }
  }
  const controller = new mod.RemoteControlController(
    {
      server,
      postStatus: (status) => {
        statuses.push(status.state);
        statuses.onStatus?.(status);
      },
      log: () => {},
    },
    { require: () => RecordingSocket, reconnectMs: 50, statusPollMs: 20 },
  );

  const readyPromise = waitForStatus(statuses, "ready");
  controller.applyConfig({
    enabled: true,
    relayUrl: "ws://relay.test/ws",
    mode: "custom",
    hostId: "host-a",
    name: "PC-A",
    e2eePublicKey: a.publicKey,
    e2eePrivateKey: a.privateKey,
    peer: {
      peers: [{ hostId: "host-b", label: "VM", e2eePublicKey: b.publicKey }],
      roots: [],
      allow: { write: true, shell: false },
      requireApproval: { shell: true },
    },
  });
  t.after(() => controller.dispose());
  await readyPromise;
  const socket = sockets.at(-1);
  const answer = (payload) => {
    const sent = socket.frames().at(-1);
    socket.deliver({ v: 1, traceId: sent.traceId, payload });
  };

  const created = controller.createPeerPairingCode();
  await new Promise((resolve) => setTimeout(resolve, 0));
  answer({ kind: "peer.pair.create.result", token: "long-token-value", expiresAt: 1_800_000 });
  assert.deepEqual(await created, { token: "long-token-value", expiresAt: 1_800_000 });

  const submitted = controller.submitPeerPairingCode("long-token-value");
  await new Promise((resolve) => setTimeout(resolve, 0));
  answer({ kind: "peer.pair.submit.result", ok: true, peerHostId: "host-c" });
  assert.deepEqual(await submitted, { ok: true, peerHostId: "host-c" });

  const listed = controller.listPeerDevices();
  await new Promise((resolve) => setTimeout(resolve, 0));
  answer({
    kind: "peer.pair.list.result",
    peers: [
      { hostId: "host-b", label: "VM", online: true, pairedAt: 10, e2eePub: b.publicKey },
      { hostId: "host-c", label: "LAPTOP", online: false, pairedAt: 20, e2eePub: c.publicKey },
      // A directory entry without a key cannot be pinned and must be ignored.
      { hostId: "host-d", online: true },
    ],
  });
  const snapshot = await listed;
  assert.deepEqual(
    snapshot.devices.map((device) => [device.hostId, device.label, device.online, device.linked]),
    [
      ["host-b", "VM", true, true],
      ["host-c", "LAPTOP", false, false],
    ],
  );
  assert.equal(snapshot.devices[0].e2eePublicKey, b.publicKey);
  assert.match(snapshot.devices[0].fingerprint, /^[0-9A-F]{4}( [0-9A-F]{4}){7}$/);
  assert.deepEqual(snapshot.security, {
    allowWrite: true,
    allowShell: false,
    requireShellApproval: true,
    allowSessionHistory: true,
    allowSessionWrite: true,
  });

  const revoked = controller.revokePeerHost("host-b");
  await new Promise((resolve) => setTimeout(resolve, 0));
  answer({ kind: "peer.pair.revoke.result", revoked: true });
  assert.equal(await revoked, true);
});
