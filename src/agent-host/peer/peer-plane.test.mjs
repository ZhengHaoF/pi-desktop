/**
 * Gateway peer plane: sealed host↔host frames over a fake relay socket.
 * Verifies dispatch, sealing, key pinning and the outbound request path.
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
async function loadPeerModule() {
  if (modulePromise) return modulePromise;
  modulePromise = importTestBundle(
    "src/agent-host/peer-plane",
    {
      packages: "external",
      absWorkingDir: root,
      stdin: {
        contents:
          'export { RemoteGateway } from "./remote/gateway.ts";\n' +
          'export * as cipher from "./remote/cipher.ts";\n' +
          'export { createPeerRequestHandler } from "./peer/peer-service.ts";\n' +
          'export { createRpcServer } from "../contract/rpc.ts";\n',
        resolveDir: srcRoot,
        loader: "ts",
      },
    },
    { projectRoot: root },
  );
  return modulePromise;
}

class FakeRelaySocket {
  constructor() {
    this.sent = [];
    this.listeners = new Map();
  }

  on(event, listener) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    this.emit("close", 1000, Buffer.from("test"));
  }

  emit(event, ...args) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  deliver(envelope) {
    this.emit("message", JSON.stringify(envelope));
  }

  frames() {
    return this.sent.map((raw) => JSON.parse(raw));
  }
}

function makeServer(mod) {
  const server = mod.createRpcServer();
  server.handle({ "system.runningCount": () => ({ count: 1, sessionIds: [] }) });
  return server;
}

async function makeGateway(mod, overrides = {}) {
  const socket = new FakeRelaySocket();
  const server = makeServer(mod);
  const gateway = new mod.RemoteGateway(server, {
    relayUrl: "wss://relay.test/ws",
    hostId: "host-a",
    connectWebSocket: async () => socket,
    ...overrides,
  });
  await gateway.start();
  await gateway.whenReady();
  socket.emit("open");
  return { socket, gateway, server };
}

function tick(ms = 60) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function peerHeader(fromHostId, toHostId, nonce) {
  return {
    v: 1,
    traceId: `t-${nonce}`,
    ts: Date.now(),
    nonce,
    role: "peer",
    fromHostId,
    toHostId,
  };
}

/** Seal a payload as the *other* host would, using the peer contexts. */
function sealAsPeer(mod, ownKeys, ownPub, peerPub, fromHostId, toHostId, payload, nonce) {
  const header = peerHeader(fromHostId, toHostId, nonce);
  const seal = mod.cipher.sealPeerContext(ownKeys.privateKey, ownPub, peerPub);
  const parts = seal.encrypt(JSON.stringify(payload), header);
  return { ...header, e2eePub: parts.e2eePub, cipher: parts.cipher, payload: parts.payload };
}

function openAsPeer(mod, ownKeys, ownPub, peerPub, frame) {
  const open = mod.cipher.openPeerContext(ownKeys.privateKey, ownPub, peerPub);
  const header = {
    v: frame.v,
    traceId: frame.traceId,
    ts: frame.ts,
    nonce: frame.nonce,
    role: frame.role,
    fromHostId: frame.fromHostId,
    toHostId: frame.toHostId,
  };
  return JSON.parse(open.decrypt(frame.cipher, frame.payload, header));
}

test("peer plane: sealed request from a paired host is answered sealed", async () => {
  const mod = await loadPeerModule();
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-plane-"));
  const file = path.join(directory, "notes.md");
  writeFileSync(file, "backend notes");

  const a = mod.cipher.generateKeyPair();
  const b = mod.cipher.generateKeyPair();
  const bKeys = mod.cipher.restoreKeyPair(b.publicKey, b.privateKey);
  const onRequest = mod.createPeerRequestHandler({ hostId: "host-a", roots: [directory] });

  const { socket, gateway } = await makeGateway(mod, {
    e2ee: a,
    peer: {
      selfHostId: "host-a",
      isPeer: (hostId) => hostId === "host-b",
      peerKeys: { "host-b": b.publicKey },
      onRequest,
    },
  });
  try {
    socket.deliver(
      sealAsPeer(
        mod,
        bKeys,
        b.publicKey,
        a.publicKey,
        "host-b",
        "host-a",
        {
          kind: "request",
          id: "q1",
          method: "peer.fs.read",
          params: { path: file },
        },
        "n1",
      ),
    );
    await tick();

    const outgoing = socket.frames().filter((frame) => frame.toHostId === "host-b");
    assert.equal(outgoing.length, 1, "exactly one response");
    const response = openAsPeer(mod, bKeys, b.publicKey, a.publicKey, outgoing[0]);
    assert.equal(response.kind, "response");
    assert.equal(response.id, "q1");
    assert.equal(response.ok, true);
    assert.equal(response.result.content, "backend notes");
    assert.equal(outgoing[0].fromHostId, "host-a");
    assert.equal(outgoing[0].role, "peer");

    // AAD binds the target: flipping toHostId breaks the tag.
    assert.throws(() => {
      const tampered = { ...outgoing[0], toHostId: "host-c" };
      openAsPeer(mod, bKeys, b.publicKey, a.publicKey, tampered);
    }, /authenticate/);
    gateway.dispose();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("peer plane: unpaired peer and swapped key are both ignored", async () => {
  const mod = await loadPeerModule();
  const a = mod.cipher.generateKeyPair();
  const b = mod.cipher.generateKeyPair();
  const c = mod.cipher.generateKeyPair();
  const cKeys = mod.cipher.restoreKeyPair(c.publicKey, c.privateKey);
  const onRequest = () => ({ kind: "response", id: "never", ok: true });

  const { socket, gateway } = await makeGateway(mod, {
    e2ee: a,
    peer: {
      selfHostId: "host-a",
      isPeer: (hostId) => hostId === "host-b",
      peerKeys: { "host-b": b.publicKey },
      onRequest,
    },
  });
  // host-c is not a peer at all.
  socket.deliver(
    sealAsPeer(
      mod,
      cKeys,
      c.publicKey,
      a.publicKey,
      "host-c",
      "host-a",
      {
        kind: "request",
        id: "u1",
        method: "peer.ping",
        params: null,
      },
      "n2",
    ),
  );
  await tick();
  assert.equal(socket.frames().filter((frame) => frame.toHostId === "host-c").length, 0);

  // host-b presents host-c's key: pinned key wins, frame dropped.
  socket.deliver(
    sealAsPeer(
      mod,
      cKeys,
      c.publicKey,
      a.publicKey,
      "host-b",
      "host-a",
      {
        kind: "request",
        id: "u2",
        method: "peer.ping",
        params: null,
      },
      "n3",
    ),
  );
  await tick();
  assert.equal(socket.frames().filter((frame) => frame.toHostId === "host-b").length, 0);
  gateway.dispose();
});

test("peer plane: outbound peerRequest seals and resolves with the reply", async () => {
  const mod = await loadPeerModule();
  const a = mod.cipher.generateKeyPair();
  const b = mod.cipher.generateKeyPair();
  const bKeys = mod.cipher.restoreKeyPair(b.publicKey, b.privateKey);

  const { socket, gateway } = await makeGateway(mod, {
    e2ee: a,
    peer: {
      selfHostId: "host-a",
      isPeer: (hostId) => hostId === "host-b",
      peerKeys: { "host-b": b.publicKey },
      onRequest: () => undefined,
    },
  });
  const pending = gateway.peerRequest("host-b", "peer.ping", null);
  await tick();
  const outgoing = socket.frames().filter((frame) => frame.toHostId === "host-b");
  assert.equal(outgoing.length, 1);
  const request = openAsPeer(mod, bKeys, b.publicKey, a.publicKey, outgoing[0]);
  assert.equal(request.method, "peer.ping");

  socket.deliver(
    sealAsPeer(
      mod,
      bKeys,
      b.publicKey,
      a.publicKey,
      "host-b",
      "host-a",
      {
        kind: "response",
        id: request.id,
        ok: true,
        result: { pong: true },
      },
      "n4",
    ),
  );
  const response = await pending;
  assert.equal(response.ok, true);
  assert.equal(response.result.pong, true);
  gateway.dispose();
});

test("peer plane: a method outside the peer allowlist is refused", async () => {
  const mod = await loadPeerModule();
  const a = mod.cipher.generateKeyPair();
  const b = mod.cipher.generateKeyPair();
  const bKeys = mod.cipher.restoreKeyPair(b.publicKey, b.privateKey);

  const { socket, gateway } = await makeGateway(mod, {
    e2ee: a,
    peer: {
      selfHostId: "host-a",
      isPeer: (hostId) => hostId === "host-b",
      peerKeys: { "host-b": b.publicKey },
      onRequest: () => ({ kind: "response", id: "would-run", ok: true }),
    },
  });
  socket.deliver(
    sealAsPeer(
      mod,
      bKeys,
      b.publicKey,
      a.publicKey,
      "host-b",
      "host-a",
      {
        kind: "request",
        id: "z1",
        method: "sessions.list",
        params: null,
      },
      "n5",
    ),
  );
  await tick();
  const outgoing = socket.frames().filter((frame) => frame.toHostId === "host-b");
  assert.equal(outgoing.length, 1);
  const response = openAsPeer(mod, bKeys, b.publicKey, a.publicKey, outgoing[0]);
  assert.equal(response.ok, false);
  assert.equal(response.error.code, "FORBIDDEN");
  // The handler was never reached.
  assert.notEqual(response.id, "would-run");
  gateway.dispose();
});

test("peer plane: requests are rejected when the host is not paired", async () => {
  const mod = await loadPeerModule();
  const a = mod.cipher.generateKeyPair();
  const b = mod.cipher.generateKeyPair();
  const { gateway } = await makeGateway(mod, {
    e2ee: a,
    peer: {
      selfHostId: "host-a",
      isPeer: (hostId) => hostId === "host-b",
      peerKeys: { "host-b": b.publicKey },
      onRequest: () => undefined,
    },
  });
  await assert.rejects(gateway.peerRequest("host-c", "peer.ping", null), /not a paired peer/);
  await assert.rejects(gateway.peerRequest("host-b", "sessions.list", null), /not allowed/);
  gateway.dispose();
});
