/**
 * Presence aggregation: the controller must turn the gateway link state, the
 * relay directory's online flag and the project-sync bracket into one
 * online/offline/syncing snapshot per paired host, and push transitions over
 * `onPresenceChanged` (the `peers.changed` stream) without flapping on hiccups.
 */
import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..", "..");
const srcRoot = path.resolve(import.meta.dirname, "..");

let modulePromise;
async function loadModule() {
  if (modulePromise) return modulePromise;
  modulePromise = importTestBundle(
    "src-agent-host-controller-presence",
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

test("controller: presence reflects link state, relay directory and sync bracket", async (t) => {
  const mod = await loadModule();
  const a = mod.cipher.generateKeyPair();
  const b = mod.cipher.generateKeyPair();
  const rpcServer = mod.createRpcServer();
  rpcServer.handle({ "system.runningCount": () => ({ count: 1, sessionIds: [] }) });
  const server = {
    attachPort: (port) => rpcServer.attachPort(port),
    detachPort: (port) => rpcServer.detachPort(port),
  };

  const statuses = [];
  const sockets = [];
  const presenceEvents = [];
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
      onPresenceChanged: (hosts) => presenceEvents.push(hosts),
    },
    // Keep the periodic poll out of the way: the test drives refreshes itself.
    { require: () => RecordingSocket, reconnectMs: 50, statusPollMs: 20, presencePollMs: 60_000 },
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
    },
  });
  t.after(() => controller.dispose());

  // While the local link is still connecting the peer reads as syncing.
  assert.equal(controller.peerPresence()[0].state, "syncing");
  await readyPromise;

  const socket = sockets.at(-1);
  // frames() re-parses the raw log on every call, so track answers by traceId.
  const answered = new Set();
  const answerDirectory = async (online) => {
    let frame;
    for (let i = 0; i < 100 && !frame; i++) {
      frame = socket
        .frames()
        .find((candidate) => candidate.payload?.kind === "peer.pair.list" && !answered.has(candidate.traceId));
      if (!frame) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(frame, "controller must query the relay directory");
    answered.add(frame.traceId);
    socket.deliver({
      v: 1,
      traceId: frame.traceId,
      payload: {
        kind: "peer.pair.list.result",
        peers: [{ hostId: "host-b", label: "VM", online }],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
  };

  // The ready transition triggers one automatic refresh.
  await answerDirectory(true);
  assert.deepEqual(controller.peerPresence(), [{ hostId: "host-b", label: "VM", online: true, state: "online" }]);

  // Project reconcile brackets the peer as syncing without touching the flag.
  controller.setPeerSyncActive(true);
  assert.equal(controller.peerPresence()[0].state, "syncing");
  assert.equal(controller.peerPresence()[0].online, true);
  controller.setPeerSyncActive(false);
  assert.equal(controller.peerPresence()[0].state, "online");

  // peerHosts refreshes the cache and reports the offline transition.
  const hostsPromise = controller.peerHosts();
  await answerDirectory(false);
  const hosts = await hostsPromise;
  assert.equal(hosts[0].state, "offline");
  assert.equal(hosts[0].online, false);
  assert.ok(presenceEvents.some((event) => event[0].state === "online"));
  assert.equal(presenceEvents.at(-1)[0].state, "offline");

  // Disabling the plane forces offline regardless of the cached flag.
  controller.applyConfig({
    enabled: false,
    relayUrl: "ws://relay.test/ws",
    mode: "custom",
    hostId: "host-a",
    name: "PC-A",
    peer: {
      peers: [{ hostId: "host-b", label: "VM", e2eePublicKey: b.publicKey }],
      roots: [],
    },
  });
  assert.equal(controller.peerPresence()[0].state, "offline");
  assert.equal(controller.peerPresence()[0].online, false);
});

test("controller: terminal account 4003 is forwarded and stops the reconnect loop", async (t) => {
  const mod = await loadModule();
  const rpcServer = mod.createRpcServer();
  rpcServer.handle({ "system.runningCount": () => ({ count: 1, sessionIds: [] }) });
  const server = {
    attachPort: (port) => rpcServer.attachPort(port),
    detachPort: (port) => rpcServer.detachPort(port),
  };

  const statuses = [];
  const revocations = [];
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
      postStatus: (status) => statuses.push(status),
      log: () => {},
      onAccountAuthRevoked: (reason) => revocations.push(reason),
    },
    { require: () => RecordingSocket, reconnectMs: 20, statusPollMs: 20 },
  );
  t.after(() => controller.dispose());

  controller.applyConfig({
    enabled: true,
    relayUrl: "wss://relay.infocloud.top/ws",
    mode: "official",
    hostId: "host-a",
    name: "PC-A",
    accountDeviceToken: "device-token-1",
  });
  await new Promise((resolve) => setTimeout(resolve, 80));

  const socket = sockets.at(-1);
  const hello = socket.frames().find((frame) => frame.payload?.kind === "hello");
  assert.deepEqual(hello.payload.auth, { deviceToken: "device-token-1" });
  assert.equal(sockets.length, 1);

  // The relay rejects the device token: terminal, no more dials.
  for (const listener of socket.listeners.get("close") ?? []) listener(4003, Buffer.from("device revoked"));
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.deepEqual(revocations, ["device revoked"]);
  assert.equal(sockets.length, 1);
  assert.equal(statuses.at(-1).state, "stopped");
  assert.equal(statuses.at(-1).lastError, "device revoked");

  // Dropping the token after revocation must not trigger another dial either.
  controller.applyConfig({
    enabled: true,
    relayUrl: "wss://relay.infocloud.top/ws",
    mode: "official",
    hostId: "host-a",
    name: "PC-A",
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(sockets.length, 1);
});
