/**
 * Writer lease: two-machine mutual exclusion, baseSize alignment (behind →
 * catch up → grant), busy refusal, force takeover, heartbeat/TTL expiry,
 * release relay, the audit line and the privacy floor. No network: two
 * services loop back through a fake request router with a controllable clock.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSessionWriter } from "./session-writer.ts";
import { forkReplicaTail, meshReplicaPath, writerAuditPath } from "../mesh-session-store.ts";

function makeEnv() {
  const root = mkdtempSync(path.join(tmpdir(), "mesh-writer-"));
  const prevEnv = process.env.PI_DESKTOP_USER_DATA;
  process.env.PI_DESKTOP_USER_DATA = path.join(root, "desktop");
  const clock = { value: 1_000_000 };
  const offline = new Set();
  const sizes = { "host-a": new Map(), "host-b": new Map() };
  const files = { "host-a": new Map(), "host-b": new Map() };
  const services = {};
  const changes = [];
  let allow = true;
  const makePorts = (hostId) => ({
    selfHostId: () => hostId,
    hosts: () => [hostId === "host-a" ? "host-b" : "host-a"],
    request: async (target, method, params) => {
      const svc = offline.has(target) ? undefined : services[target];
      if (!svc) return { ok: false, error: { code: "X", message: "offline" } };
      try {
        return { ok: true, result: await svc.extras[method](hostId, params) };
      } catch (err) {
        return { ok: false, error: { code: err.code ?? "X", message: err.message } };
      }
    },
    sessionSize: async (id) => sizes[hostId].get(id) ?? null,
    sessionPath: async (id) => files[hostId].get(id) ?? null,
    sessionProjectId: async (id) => (sizes[hostId].has(id) ? "proj:shared" : null),
    isSharedProject: async (id) => id === "proj:shared",
    allowSessionWrite: () => allow,
    catchUp: async (id, _peer, target) => {
      sizes[hostId].set(id, target);
    },
    announce: async () => {},
    onChange: (sessionId, writer) => changes.push({ hostId, sessionId, writer }),
    now: () => clock.value,
    ttlMs: 30_000,
    heartbeatMs: 60_000,
  });
  services["host-a"] = createSessionWriter(makePorts("host-a"));
  services["host-b"] = createSessionWriter(makePorts("host-b"));
  return {
    root,
    clock,
    sizes,
    files,
    changes,
    a: services["host-a"],
    b: services["host-b"],
    setAllow: (value) => {
      allow = value;
    },
    setOffline: (hostId) => {
      offline.add(hostId);
    },
    seed(id, sizeA, sizeB) {
      sizes["host-a"].set(id, sizeA);
      sizes["host-b"].set(id, sizeB);
    },
    dispose() {
      services["host-a"].stop();
      services["host-b"].stop();
      if (prevEnv === undefined) delete process.env.PI_DESKTOP_USER_DATA;
      else process.env.PI_DESKTOP_USER_DATA = prevEnv;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("aligned acquire grants; the other host is refused busy until release", async () => {
  const env = makeEnv();
  try {
    env.seed("s1", 100, 100);
    const granted = await env.a.acquireLocal("s1");
    assert.equal(granted.granted, true);
    assert.equal(granted.baseSize, 100);
    assert.equal((await env.a.getState("s1")).held, true);
    // B sees A as the writer and is refused.
    const refused = await env.b.acquireLocal("s1");
    assert.equal(refused.granted, false);
    assert.equal(refused.reason, "busy");
    assert.equal(refused.currentWriter.hostId, "host-a");
    // Release relays the write permission to B.
    await env.a.releaseLocal("s1");
    assert.equal((await env.a.getState("s1")).held, false);
    const next = await env.b.acquireLocal("s1");
    assert.equal(next.granted, true);
    assert.equal((await env.b.getState("s1")).writer.hostId, "host-b");
  } finally {
    env.dispose();
  }
});

test("behind requester catches up to baseSize then is granted", async () => {
  const env = makeEnv();
  try {
    env.seed("s1", 50, 100);
    const granted = await env.a.acquireLocal("s1");
    assert.equal(granted.granted, true);
    assert.equal(granted.baseSize, 100, "aligned to the peer's size after catch-up");
    assert.equal(env.sizes["host-a"].get("s1"), 100);
  } finally {
    env.dispose();
  }
});

test("force takeover grants and the displaced holder's heartbeat is lost", async () => {
  const env = makeEnv();
  try {
    env.seed("s1", 100, 100);
    await env.a.acquireLocal("s1");
    const aLease = (await env.a.getState("s1")).writer.leaseId;
    const forced = await env.b.acquireLocal("s1", { force: true });
    assert.equal(forced.granted, true);
    assert.equal((await env.b.getState("s1")).writer.hostId, "host-b");
    // A's heartbeat is no longer recognised by B.
    const beat = await env.b.extras["peer.session.heartbeat"]("host-a", { sessionId: "s1", leaseId: aLease });
    assert.equal(beat.ok, false);
    assert.equal(beat.reason, "lost");
  } finally {
    env.dispose();
  }
});

test("TTL expiry frees a dead holder's lease; heartbeat extends a live one", async () => {
  const env = makeEnv();
  try {
    env.seed("s1", 100, 100);
    await env.a.acquireLocal("s1");
    const aLease = (await env.a.getState("s1")).writer.leaseId;
    // Heartbeat at +20s extends B's record of A to +50s.
    env.clock.value += 20_000;
    const beat = await env.b.extras["peer.session.heartbeat"]("host-a", { sessionId: "s1", leaseId: aLease });
    assert.equal(beat.ok, true);
    env.clock.value += 20_000; // +40s: A alive and self-held → B refused.
    assert.equal((await env.b.acquireLocal("s1")).reason, "busy");
    // A dies (unreachable); its lease expires at +50s, so B takes over at +55s.
    env.clock.value += 15_000; // +55s
    env.setOffline("host-a");
    const freed = await env.b.acquireLocal("s1");
    assert.equal(freed.granted, true, "B takes over the expired lease of a dead holder");
  } finally {
    env.dispose();
  }
});

test("writer audit line is recorded out-of-band without mutating the transcript", async () => {
  const env = makeEnv();
  try {
    env.seed("s1", 100, 100);
    const file = path.join(env.root, "s1.jsonl");
    const header = `${JSON.stringify({ type: "session", id: "s1", cwd: "/", version: 3 })}\n`;
    writeFileSync(file, header, "utf8");
    env.files["host-a"].set("s1", file);
    await env.a.acquireLocal("s1");
    assert.equal(readFileSync(file, "utf8"), header, "conversation transcript stays clean");
    const auditBody = readFileSync(writerAuditPath(), "utf8");
    assert.ok(auditBody.includes('"type":"desktop/writer"'), "audit line recorded in mesh store");
    assert.ok(auditBody.includes('"hostId":"host-a"'));
  } finally {
    env.dispose();
  }
});

test("privacy floor and shared-project guard refuse writing", async () => {
  const env = makeEnv();
  try {
    env.seed("s1", 100, 100);
    env.setAllow(false);
    await assert.rejects(() => env.a.acquireLocal("s1"), /disabled/);
    env.setAllow(true);
    // A session unknown to this host (no projectId) is refused.
    await assert.rejects(() => env.a.acquireLocal("unknown"), /shared projects/);
  } finally {
    env.dispose();
  }
});

test("forkReplicaTail preserves the diverged tail without touching the main copy", () => {
  const root = mkdtempSync(path.join(tmpdir(), "mesh-fork-"));
  const prevEnv = process.env.PI_DESKTOP_USER_DATA;
  process.env.PI_DESKTOP_USER_DATA = root;
  try {
    const header = `${JSON.stringify({ type: "session", id: "s1", cwd: "/", version: 3 })}\n`;
    const prefix = `${header}{"m":1}\n`;
    const tail = '{"m":2}\n{"m":3}\n';
    mkdirSync(path.dirname(meshReplicaPath("s1")), { recursive: true });
    writeFileSync(meshReplicaPath("s1"), prefix + tail, "utf8");
    const fork = forkReplicaTail("s1", "host-a", Buffer.byteLength(prefix), 123);
    assert.ok(fork && existsSync(fork), "fork file created");
    const forkBody = readFileSync(fork, "utf8");
    assert.ok(forkBody.includes('"conflictForkFrom":"s1"'), "fork links its origin");
    assert.ok(forkBody.endsWith(tail), "diverged tail preserved");
    assert.equal(readFileSync(meshReplicaPath("s1"), "utf8"), prefix + tail, "main copy untouched");
    // No tail beyond commonSize → nothing to fork.
    assert.equal(forkReplicaTail("s1", "host-a", Buffer.byteLength(prefix + tail)), null);
  } finally {
    if (prevEnv === undefined) delete process.env.PI_DESKTOP_USER_DATA;
    else process.env.PI_DESKTOP_USER_DATA = prevEnv;
    rmSync(root, { recursive: true, force: true });
  }
});
