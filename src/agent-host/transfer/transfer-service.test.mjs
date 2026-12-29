import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../../../server/src/config.ts";
import { AuditLog } from "../../../server/src/audit.ts";
import { PairingService } from "../../../server/src/pairing.ts";
import { ConnectionRegistry } from "../../../server/src/registry.ts";
import { RelayTransferStore } from "../../../server/src/transfer.ts";
import { createPeerRequestHandler } from "../peer/peer-service.ts";
import { setPeerToolRouter } from "../peer/peer-router.ts";
import { FileTransferService } from "./transfer-service.ts";
import { createTransferFileTool } from "./transfer-tool.ts";

async function startRelayFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-xfer-svc-relay-"));
  const config = loadConfig({
    RELAY_TRANSFER_DIR: path.join(dir, "transfers"),
    RELAY_TRANSFER_MAX_BYTES: String(20 * 1024 * 1024),
    RELAY_TRANSFER_QUOTA_BYTES: String(40 * 1024 * 1024),
    RELAY_TRANSFER_TTL_MS: "60000",
    RELAY_TRANSFER_UPLOAD_IDLE_MS: "10000",
  });
  const audit = new AuditLog();
  const pairing = new PairingService(config, audit);
  const registry = new ConnectionRegistry(config, audit);
  const store = new RelayTransferStore({ config, audit, pairing, registry }, { sweepIntervalMs: 60_000 });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    void store.handleRequest(req, res, url).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
  const close = async () => {
    store.close();
    await new Promise((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  };
  return { wsUrl, store, close };
}

function createHostPair(relay, options = {}) {
  const dirA = mkdtempSync(path.join(tmpdir(), "pi-xfer-a-"));
  const dirB = mkdtempSync(path.join(tmpdir(), "pi-xfer-b-"));
  const rootA = path.join(dirA, "root");
  const rootB = path.join(dirB, "root");
  const inboxA = path.join(dirA, "inbox");
  const inboxB = path.join(dirB, "inbox");
  mkdirSync(rootA, { recursive: true });
  mkdirSync(rootB, { recursive: true });

  const services = {};
  const handlers = {};
  let slotAllocations = 0;

  const peerRequest = async (fromHostId, targetHostId, method, params) => {
    const handler = handlers[targetHostId];
    return handler(fromHostId, { kind: "request", id: `${fromHostId}-${Date.now()}-${Math.random()}`, method, params });
  };

  const makeService = (hostId, inboxDir) =>
    new FileTransferService({
      relayUrl: () => relay.wsUrl,
      selfHostId: () => hostId,
      selfHostLabel: () => hostId.toUpperCase(),
      listPairedDevices: async () => [],
      listPairedPeers: async () => [{ hostId: hostId === "host-a" ? "host-b" : "host-a", online: true }],
      peerRequest: (targetHostId, method, params) => peerRequest(hostId, targetHostId, method, params),
      assertReadablePath: async () => {},
      createRelaySlot: async (size) => {
        slotAllocations += 1;
        const created = relay.store.createSlotForActor(hostId, size);
        if (!created.ok) throw new Error(created.error);
        return created.slot;
      },
      authorizeTransferRead: (fromId, candidate) => handlers[hostId].authorizeTransferRead(fromId, candidate),
      authorizeTransferWrite: (fromId, input) => handlers[hostId].authorizeTransferWrite(fromId, input),
      emitChanged: () => {},
      inboxDir,
      completionTimeoutMs: 10_000,
    });

  services["host-a"] = makeService("host-a", inboxA);
  services["host-b"] = makeService("host-b", inboxB);

  handlers["host-a"] = createPeerRequestHandler({
    hostId: "host-a",
    roots: [rootA],
    allow: { write: true, shell: false },
    requireApproval: { write: false, shell: true },
    extras: services["host-a"].extras,
  });
  handlers["host-b"] = createPeerRequestHandler({
    hostId: "host-b",
    roots: [rootB],
    allow: { write: options.allowWriteB ?? true, shell: false },
    requireApproval: { write: options.requireApprovalWriteB ?? false, shell: true },
    extras: services["host-b"].extras,
  });

  setPeerToolRouter({
    selfHostId: () => "host-a",
    hosts: () => ["host-b"],
    request: (targetHostId, method, params) => peerRequest("host-a", targetHostId, method, params),
  });

  const cleanup = () => {
    setPeerToolRouter(null);
    handlers["host-a"].dispose?.();
    handlers["host-b"].dispose?.();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  };

  return {
    dirA,
    dirB,
    rootA,
    rootB,
    inboxA,
    inboxB,
    services,
    handlers,
    slotAllocations: () => slotAllocations,
    cleanup,
  };
}

test("transfer_file pushes binary file to peer root, verifies SHA-256, and deletes Relay blob", async (t) => {
  const relay = await startRelayFixture();
  t.after(relay.close);
  const env = createHostPair(relay);
  t.after(env.cleanup);

  const src = path.join(env.rootA, "bundle.bin");
  const dst = path.join(env.rootB, "nested", "bundle.bin");
  const payload = Buffer.alloc(1024 * 1024 + 12345);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17 + 3) & 0xff;
  writeFileSync(src, payload);

  const tool = createTransferFileTool(env.services["host-a"]);
  const result = await tool.execute("call-1", { fromPath: src, toHost: "host-b", toPath: dst }, undefined, undefined, {
    hasUI: true,
    ui: {},
  });

  assert.equal(result.details.status, "completed");
  assert.equal(result.details.bytes, payload.length);
  assert.deepEqual(readFileSync(dst), payload);
  assert.equal(relay.store.slotCount(), 0);
  assert.equal(env.slotAllocations(), 1);
});

test("transfer_file pulls file from peer root and supports 0-byte empty files without Relay slots", async (t) => {
  const relay = await startRelayFixture();
  t.after(relay.close);
  const env = createHostPair(relay);
  t.after(env.cleanup);

  const remoteFile = path.join(env.rootB, "remote.bin");
  const localDest = path.join(env.rootA, "pulled.bin");
  const payload = Buffer.from([0, 1, 2, 3, 254, 255, 42]);
  writeFileSync(remoteFile, payload);

  const tool = createTransferFileTool(env.services["host-a"]);
  const pullRes = await tool.execute(
    "call-2",
    { fromHost: "host-b", fromPath: remoteFile, toPath: localDest },
    undefined,
    undefined,
    { hasUI: true, ui: {} },
  );
  assert.equal(pullRes.details.status, "completed");
  assert.deepEqual(readFileSync(localDest), payload);
  assert.equal(relay.store.slotCount(), 0);
  assert.equal(env.slotAllocations(), 1);

  // 0-byte push and pull bypass Relay completely
  const emptyLocal = path.join(env.rootA, ".gitkeep");
  const emptyRemote = path.join(env.rootB, ".gitkeep");
  const emptyPull = path.join(env.rootA, "pulled.gitkeep");
  writeFileSync(emptyLocal, Buffer.alloc(0));

  await tool.execute("call-3", { fromPath: emptyLocal, toHost: "host-b", toPath: emptyRemote }, undefined, undefined, {
    hasUI: true,
    ui: {},
  });
  assert.equal(readFileSync(emptyRemote).length, 0);

  await tool.execute("call-4", { fromHost: "host-b", fromPath: emptyRemote, toPath: emptyPull }, undefined, undefined, {
    hasUI: true,
    ui: {},
  });
  assert.equal(readFileSync(emptyPull).length, 0);
  assert.equal(env.slotAllocations(), 1);
});

test("root mode enforces exposed roots, write floor, approval tickets, and rejects non-peer devices", async (t) => {
  const relay = await startRelayFixture();
  t.after(relay.close);

  // 1. Phone / non-peer cannot use mode: "root"
  const env = createHostPair(relay, { requireApprovalWriteB: true });
  t.after(env.cleanup);

  assert.throws(
    () =>
      env.services["host-b"].receiveOffer({
        transferId: "phone-root",
        fileName: "evil.txt",
        size: 1,
        encryptedSize: 0,
        mime: "text/plain",
        sha256: "",
        key: "",
        baseNonce: "",
        chunkSize: 1024,
        relayHttpUrl: "",
        downloadToken: "",
        expiresAt: Date.now() + 1000,
        channel: "relay",
        fromId: "phone-1",
        fromLabel: "Phone",
        fromRole: "device",
        mode: "root",
        targetPath: path.join(env.rootB, "evil.txt"),
      }),
    /forbidden for non-peer devices/i,
  );

  const src = path.join(env.rootA, "secret.txt");
  writeFileSync(src, "hello peer");
  const tool = createTransferFileTool(env.services["host-a"]);

  // 2. Denied approval aborts before uploading anything to Relay
  await assert.rejects(
    tool.execute(
      "call-deny",
      { fromPath: src, toHost: "host-b", toPath: path.join(env.rootB, "denied.txt") },
      undefined,
      undefined,
      { hasUI: true, ui: { confirm: async () => false } },
    ),
    /PEER_APPROVAL_DENIED/,
  );
  assert.equal(env.slotAllocations(), 0);
  assert.equal(existsSync(path.join(env.rootB, "denied.txt")), false);

  // 3. Approved transfer retries with one-use ticket and succeeds
  let confirmCalls = 0;
  const okRes = await tool.execute(
    "call-allow",
    { fromPath: src, toHost: "host-b", toPath: path.join(env.rootB, "approved.txt") },
    undefined,
    undefined,
    {
      hasUI: true,
      ui: {
        confirm: async () => {
          confirmCalls += 1;
          return true;
        },
      },
    },
  );
  assert.equal(confirmCalls, 1);
  assert.equal(okRes.details.status, "completed");
  assert.equal(readFileSync(path.join(env.rootB, "approved.txt"), "utf8"), "hello peer");
  assert.equal(env.slotAllocations(), 1);

  // 4. Outside exposed root is denied before uploading
  await assert.rejects(
    tool.execute(
      "call-outside",
      { fromPath: src, toHost: "host-b", toPath: path.join(env.dirB, "outside.txt") },
      undefined,
      undefined,
      { hasUI: true, ui: { confirm: async () => true } },
    ),
    /outside the exposed roots/i,
  );
  assert.equal(env.slotAllocations(), 1);

  // 5. Local-to-local is rejected
  await assert.rejects(
    tool.execute("call-local", { fromPath: src, toPath: path.join(env.rootA, "copy.txt") }, undefined, undefined, {
      hasUI: true,
      ui: {},
    }),
    /both source and destination are on this machine/i,
  );

  // 6. allow.write === false rejects pushes
  const roEnv = createHostPair(relay, { allowWriteB: false });
  t.after(roEnv.cleanup);
  const roSrc = path.join(roEnv.rootA, "ro.txt");
  writeFileSync(roSrc, "nope");
  const roTool = createTransferFileTool(roEnv.services["host-a"]);
  await assert.rejects(
    roTool.execute(
      "call-ro",
      { fromPath: roSrc, toHost: "host-b", toPath: path.join(roEnv.rootB, "ro.txt") },
      undefined,
      undefined,
      { hasUI: true, ui: { confirm: async () => true } },
    ),
    /does not accept remote writes/i,
  );
});
