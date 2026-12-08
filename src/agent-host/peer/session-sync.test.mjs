/**
 * Session mirroring (read path): shared-project guards, chunked incremental
 * pulls, header validation, reconcile/prune, floor enforcement and change
 * pushes. Real fs under temp roots; the request port is a fake loopback.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSessionSync } from "./session-sync.ts";
import { MESH_SESSION_MAX_BYTES, meshReplicaPath, readMeshIndex } from "../mesh-session-store.ts";

function makeEnv(overrides = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "mesh-sync-"));
  const prevEnv = process.env.PI_DESKTOP_USER_DATA;
  process.env.PI_DESKTOP_USER_DATA = path.join(root, "desktop");
  const sessionsDir = path.join(root, "sessions");
  const localDir = path.join(root, "local-sessions");
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(localDir, { recursive: true });
  const files = new Map();
  const localFiles = new Map();
  const pushed = [];
  const originPath = (id) => path.join(sessionsDir, `${id}.jsonl`);
  const localPath = (id) => path.join(localDir, `${id}.jsonl`);
  return {
    root,
    files,
    localFiles,
    pushed,
    originPath,
    localPath,
    writeOrigin(id, lines, meta = {}) {
      const header = JSON.stringify({ type: "session", id, cwd: "/x", version: 3 });
      const body = `${[header, ...lines].join("\n")}\n`;
      writeFileSync(originPath(id), body, "utf8");
      files.set(id, { projectId: "proj:shared", modified: "2026-01-03T00:00:00Z", ...meta });
      return body;
    },
    writeLocal(id, lines, meta = {}) {
      const header = JSON.stringify({ type: "session", id, cwd: "/x", version: 3 });
      const body = `${[header, ...lines].join("\n")}\n`;
      writeFileSync(localPath(id), body, "utf8");
      localFiles.set(id, { projectId: "proj:shared", modified: "2026-01-03T00:00:00Z", ...meta });
      return body;
    },
    ports: {
      hosts: () => ["host-b"],
      pollIntervalMs: 60_000,
      request: async (hostId, method, params) => {
        pushed.push({ hostId, method, params });
        if (method === "peer.session.mirrorPull") {
          const file = originPath(params.sessionId);
          if (!existsSync(file)) return { ok: false, error: { code: "X", message: "session not found" } };
          const buf = readFileSync(file);
          const offset = params.offset ?? 0;
          const max = Math.min(params.maxBytes ?? 1024 * 1024, Math.max(0, buf.length - offset));
          const chunk = buf.subarray(offset, offset + max);
          return {
            ok: true,
            result: {
              chunk: chunk.toString("base64"),
              size: buf.length,
              eof: offset + max >= buf.length,
              ...(offset === 0 ? { headerId: JSON.parse(buf.toString("utf8").split("\n", 1)[0]).id } : {}),
            },
          };
        }
        if (method === "peer.session.mirrorList") {
          return {
            ok: true,
            result: {
              sessions: [...files.entries()].map(([id, m]) => ({
                sessionId: id,
                projectId: m.projectId,
                ...(m.name ? { name: m.name } : {}),
                size: readFileSync(originPath(id)).length,
                modified: m.modified,
              })),
            },
          };
        }
        return { ok: true };
      },
      listSessions: async () =>
        [...localFiles.entries()].map(([id, m]) => ({
          id,
          projectId: m.projectId,
          modified: m.modified,
          ...(m.name ? { name: m.name } : {}),
        })),
      resolveSessionPath: async (id) => (localFiles.has(id) ? localPath(id) : null),
      isSharedProject: async (id) => id === "proj:shared",
      allowSessionHistory: () => true,
      onChange: () => {},
      ...overrides,
    },
    dispose() {
      if (prevEnv === undefined) delete process.env.PI_DESKTOP_USER_DATA;
      else process.env.PI_DESKTOP_USER_DATA = prevEnv;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function waitFor(fn, timeout = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    // The predicate may observe a transient state (e.g. a replica mid-reset);
    // a throwing predicate just means "not yet".
    let ok;
    try {
      ok = fn();
    } catch {
      ok = false;
    }
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

test("mirrorList lists shared sessions with sizes and honors the floor", async () => {
  const env = makeEnv();
  const svc = createSessionSync(env.ports);
  try {
    const body = env.writeLocal("s1", ['{"type":"message"}'], { name: "One" });
    env.writeLocal("s2", ['{"type":"message"}'], { projectId: "proj:private" });
    const res = await svc.extras["peer.session.mirrorList"]("host-b", {});
    assert.deepEqual(
      res.sessions.map((s) => s.sessionId),
      ["s1"],
      "private-project sessions never cross",
    );
    assert.equal(res.sessions[0].size, Buffer.byteLength(body));
    assert.equal(res.sessions[0].name, "One");
    const off = createSessionSync({ ...env.ports, allowSessionHistory: () => false });
    await assert.rejects(() => off.extras["peer.session.mirrorList"]("host-b", {}), /disabled/);
    off.stop();
  } finally {
    svc.stop();
    env.dispose();
  }
});

test("mirrorPull serves bounded chunks with header id and eof", async () => {
  const env = makeEnv();
  const svc = createSessionSync(env.ports);
  try {
    const body = env.writeLocal("s1", ['{"type":"message","n":1}', '{"type":"message","n":2}']);
    const size = Buffer.byteLength(body);
    const first = await svc.extras["peer.session.mirrorPull"]("host-b", { sessionId: "s1", offset: 0, maxBytes: 10 });
    assert.equal(first.headerId, "s1");
    assert.equal(first.size, size);
    assert.equal(first.eof, false);
    assert.equal(Buffer.from(first.chunk, "base64").toString("utf8"), body.slice(0, 10));
    const rest = await svc.extras["peer.session.mirrorPull"]("host-b", {
      sessionId: "s1",
      offset: 10,
      maxBytes: 1024 * 1024,
    });
    assert.equal(rest.eof, true);
    assert.equal(Buffer.from(rest.chunk, "base64").toString("utf8"), body.slice(10));
    const past = await svc.extras["peer.session.mirrorPull"]("host-b", { sessionId: "s1", offset: size, maxBytes: 10 });
    assert.equal(past.chunk, "");
    assert.equal(past.eof, true);
    await assert.rejects(
      () => svc.extras["peer.session.mirrorPull"]("host-b", { sessionId: "../evil", offset: 0 }),
      /invalid session id/,
    );
    await assert.rejects(
      () => svc.extras["peer.session.mirrorPull"]("host-b", { sessionId: "nope", offset: 0 }),
      /not found/,
    );
    env.writeLocal("s2", ["x"], { projectId: "proj:private" });
    await assert.rejects(
      () => svc.extras["peer.session.mirrorPull"]("host-b", { sessionId: "s2", offset: 0 }),
      /shared projects/,
    );
  } finally {
    svc.stop();
    env.dispose();
  }
});

test("mirrorChanged replicates the full transcript, then only the delta", async () => {
  const env = makeEnv();
  const svc = createSessionSync(env.ports);
  try {
    const body = env.writeOrigin("s1", ['{"type":"message","n":1}']);
    await svc.extras["peer.session.mirrorChanged"]("host-a", {
      sessionId: "s1",
      projectId: "proj:shared",
      size: Buffer.byteLength(body),
      modified: "2026-01-03T00:00:00Z",
      name: "One",
    });
    await waitFor(() => svc.snapshot()[0]?.state === "synced");
    assert.equal(readFileSync(meshReplicaPath("s1"), "utf8"), body);
    assert.equal(readMeshIndex()[0].syncedSize, Buffer.byteLength(body));
    assert.equal(svc.snapshot()[0].name, "One");
    // A second claimant for the same session is ignored (two-machine phase).
    await svc.extras["peer.session.mirrorChanged"]("host-z", {
      sessionId: "s1",
      projectId: "proj:shared",
      size: 999,
    });
    assert.equal(svc.snapshot()[0].originHostId, "host-a");
    // Incremental: append and re-announce; the pull starts at the watermark.
    env.pushed.length = 0;
    const line = '{"type":"message","n":2}\n';
    appendFileSync(env.originPath("s1"), line, "utf8");
    const newSize = Buffer.byteLength(body + line);
    await svc.extras["peer.session.mirrorChanged"]("host-a", {
      sessionId: "s1",
      projectId: "proj:shared",
      size: newSize,
      modified: "2026-01-04T00:00:00Z",
    });
    await waitFor(() => svc.snapshot()[0]?.size === newSize && svc.snapshot()[0]?.state === "synced");
    assert.equal(readFileSync(meshReplicaPath("s1"), "utf8"), body + line);
    const pulls = env.pushed.filter((c) => c.method === "peer.session.mirrorPull");
    assert.equal(pulls[0].params.offset, Buffer.byteLength(body), "delta pull starts at the watermark");
  } finally {
    svc.stop();
    env.dispose();
  }
});

test("reconcile pulls missing replicas, prunes deleted/private origins and keeps replicas when offline", async () => {
  const env = makeEnv();
  const svc = createSessionSync(env.ports);
  try {
    const body1 = env.writeOrigin("s1", ['{"type":"message"}']);
    env.writeOrigin("s2", ['{"type":"message"}']);
    env.writeOrigin("s3", ["x"], { projectId: "proj:private" });
    await svc.reconcile();
    assert.deepEqual(
      svc
        .snapshot()
        .map((s) => s.sessionId)
        .sort(),
      ["s1", "s2"],
      "private project never mirrors",
    );
    assert.equal(readFileSync(meshReplicaPath("s1"), "utf8"), body1);
    // Origin deletes s2 → replica pruned.
    env.files.delete("s2");
    rmSync(env.originPath("s2"), { force: true });
    await svc.reconcile();
    assert.deepEqual(
      svc.snapshot().map((s) => s.sessionId),
      ["s1"],
    );
    assert.ok(!existsSync(meshReplicaPath("s2")));
    // Offline host: reconcile must not prune.
    const offline = createSessionSync({
      ...env.ports,
      request: async () => {
        throw new Error("offline");
      },
    });
    await offline.reconcile();
    assert.deepEqual(
      offline.snapshot().map((s) => s.sessionId),
      ["s1"],
    );
    offline.stop();
  } finally {
    svc.stop();
    env.dispose();
  }
});

test("origin shrink restarts the replica and header mismatch marks stale", async () => {
  const env = makeEnv();
  const svc = createSessionSync(env.ports);
  try {
    const body = env.writeOrigin("s1", ['{"type":"message","n":1}', '{"type":"message","n":2}']);
    await svc.extras["peer.session.mirrorChanged"]("host-a", {
      sessionId: "s1",
      projectId: "proj:shared",
      size: Buffer.byteLength(body),
    });
    await waitFor(() => svc.snapshot()[0]?.state === "synced");
    // Origin rewritten shorter (compaction): replica restarts from zero.
    const shorter = env.writeOrigin("s1", ['{"type":"message","n":1}']);
    await svc.extras["peer.session.mirrorChanged"]("host-a", {
      sessionId: "s1",
      projectId: "proj:shared",
      size: Buffer.byteLength(shorter),
    });
    await waitFor(
      () => readFileSync(meshReplicaPath("s1"), "utf8") === shorter && svc.snapshot()[0]?.state === "synced",
    );
    // Header mismatch: origin file claims a different session id.
    writeFileSync(
      env.originPath("s9"),
      `${JSON.stringify({ type: "session", id: "other", cwd: "/x", version: 3 })}\n{"m":1}\n`,
      "utf8",
    );
    env.files.set("s9", { projectId: "proj:shared", modified: "2026-01-03T00:00:00Z" });
    await svc.extras["peer.session.mirrorChanged"]("host-a", {
      sessionId: "s9",
      projectId: "proj:shared",
      size: 100,
    });
    await waitFor(() => svc.snapshot().find((s) => s.sessionId === "s9")?.state === "stale");
  } finally {
    svc.stop();
    env.dispose();
  }
});

test("maintain enforces the floor and pushes local changes once per size", async () => {
  const env = makeEnv();
  let allow = true;
  const svc = createSessionSync({ ...env.ports, allowSessionHistory: () => allow });
  try {
    const body = env.writeOrigin("s1", ['{"type":"message"}'], { name: "One" });
    await svc.extras["peer.session.mirrorChanged"]("host-a", {
      sessionId: "s1",
      projectId: "proj:shared",
      size: Buffer.byteLength(body),
    });
    await waitFor(() => svc.snapshot()[0]?.state === "synced");
    const localBody = env.writeLocal("s-local", ['{"type":"message"}'], { name: "Local" });
    env.pushed.length = 0;
    await svc.maintain();
    const announces = env.pushed.filter((c) => c.method === "peer.session.mirrorChanged");
    assert.equal(announces.length, 1, "first maintain announces the local shared session only");
    assert.equal(announces[0].params.sessionId, "s-local");
    assert.equal(announces[0].params.size, Buffer.byteLength(localBody));
    env.pushed.length = 0;
    await svc.maintain();
    assert.equal(
      env.pushed.filter((c) => c.method === "peer.session.mirrorChanged").length,
      0,
      "unchanged size does not re-push",
    );
    appendFileSync(env.localPath("s-local"), '{"type":"message","n":2}\n', "utf8");
    await svc.maintain();
    assert.equal(env.pushed.filter((c) => c.method === "peer.session.mirrorChanged").length, 1);
    // Floor off → replicas dropped locally.
    allow = false;
    await svc.maintain();
    assert.deepEqual(svc.snapshot(), []);
    assert.ok(!existsSync(meshReplicaPath("s1")));
  } finally {
    svc.stop();
    env.dispose();
  }
});

test("maintain drops replicas whose project stopped being shared", async () => {
  const env = makeEnv();
  // Sharing state is per project (the registry is authoritative), so unsharing
  // flips isSharedProject for the same projectId — the entry keeps its id.
  let shared = true;
  const svc = createSessionSync({ ...env.ports, isSharedProject: async () => shared });
  try {
    const body = env.writeOrigin("s1", ["x"]);
    await svc.extras["peer.session.mirrorChanged"]("host-a", {
      sessionId: "s1",
      projectId: "proj:shared",
      size: Buffer.byteLength(body),
    });
    await waitFor(() => svc.snapshot()[0]?.state === "synced");
    shared = false;
    await svc.maintain();
    assert.deepEqual(svc.snapshot(), []);
    assert.ok(!existsSync(meshReplicaPath("s1")));
  } finally {
    svc.stop();
    env.dispose();
  }
});

test("replica at the 50 MiB cap is marked stale instead of growing", async () => {
  const env = makeEnv();
  const svc = createSessionSync(env.ports);
  try {
    const body = env.writeOrigin("s1", ["x"]);
    await svc.extras["peer.session.mirrorChanged"]("host-a", {
      sessionId: "s1",
      projectId: "proj:shared",
      size: Buffer.byteLength(body),
    });
    await waitFor(() => svc.snapshot()[0]?.state === "synced");
    truncateSync(meshReplicaPath("s1"), MESH_SESSION_MAX_BYTES);
    await svc.extras["peer.session.mirrorChanged"]("host-a", {
      sessionId: "s1",
      projectId: "proj:shared",
      size: MESH_SESSION_MAX_BYTES + 10,
    });
    await waitFor(() => svc.snapshot()[0]?.state === "stale");
  } finally {
    svc.stop();
    env.dispose();
  }
});

test("bidirectional continuation syncs back into the native origin without echo loops", async () => {
  const env = makeEnv();
  const svcA = createSessionSync({
    ...env.ports,
    onOriginUpdated: (id) => env.pushed.push({ hostId: "local", method: "originUpdated", params: { id } }),
  });
  try {
    const line1 = `${JSON.stringify({ type: "session", id: "s1", cwd: "/", version: 3 })}\n`;
    const body = env.writeLocal("s1", [line1.trim()]);
    const peerChunk = `${JSON.stringify({ type: "message", message: { role: "user", content: "from B" } })}\n`;
    const peerTotal = body + peerChunk;
    const svc = createSessionSync({
      ...env.ports,
      request: async (hostId, method, params) => {
        env.pushed.push({ hostId, method, params });
        if (method === "peer.session.mirrorPull") {
          const offset = Number(params.offset ?? 0);
          return {
            ok: true,
            result: {
              chunk: Buffer.from(peerTotal.slice(offset)).toString("base64"),
              size: Buffer.byteLength(peerTotal),
              eof: true,
              headerId: "s1",
            },
          };
        }
        return { ok: true };
      },
      onOriginUpdated: (id) => env.pushed.push({ hostId: "local", method: "originUpdated", params: { id } }),
    });
    try {
      await svc.extras["peer.session.mirrorChanged"]("host-b", {
        sessionId: "s1",
        projectId: "proj:shared",
        size: Buffer.byteLength(peerTotal),
      });
      await waitFor(() => env.pushed.some((p) => p.method === "originUpdated"));
      assert.equal(readFileSync(env.localPath("s1"), "utf8"), peerTotal);
      env.pushed.length = 0;
      await svc.maintain();
      assert.equal(
        env.pushed.filter((p) => p.method === "peer.session.mirrorChanged").length,
        0,
        "pulled bytes are not echoed back to peer",
      );
    } finally {
      svc.stop();
    }
  } finally {
    svcA.stop();
    env.dispose();
  }
});

test("remove records tombstone, broadcasts peer.session.delete, and ignores offline resurrection", async () => {
  const env = makeEnv();
  const peerDeleted = [];
  let peerRemoteList = [];
  const svc = createSessionSync({
    ...env.ports,
    request: async (hostId, method, params) => {
      if (method === "peer.session.mirrorList") {
        env.pushed.push({ hostId, method, params });
        return { ok: true, result: { sessions: peerRemoteList } };
      }
      return env.ports.request(hostId, method, params);
    },
    onPeerDeleted: (id) => {
      peerDeleted.push(id);
    },
  });
  try {
    const body = env.writeOrigin("s1", [`${JSON.stringify({ type: "session", id: "s1", cwd: "/", version: 3 })}`]);
    await svc.extras["peer.session.mirrorChanged"]("host-a", {
      sessionId: "s1",
      projectId: "proj:shared",
      size: Buffer.byteLength(body),
    });
    await waitFor(() => svc.snapshot()[0]?.state === "synced");
    assert.ok(existsSync(meshReplicaPath("s1")));

    env.pushed.length = 0;
    await svc.remove("s1");
    assert.deepEqual(svc.snapshot(), []);
    assert.ok(!existsSync(meshReplicaPath("s1")));
    await waitFor(() => env.pushed.some((p) => p.method === "peer.session.delete" && p.params.sessionId === "s1"));

    // Peer comes back online still advertising s1: tombstone suppresses pull and notifies delete.
    env.pushed.length = 0;
    peerRemoteList = [{ sessionId: "s1", projectId: "proj:shared", size: 99, modified: "2026-01-05T00:00:00Z" }];
    await svc.reconcile();
    assert.deepEqual(svc.snapshot(), []);
    assert.ok(!existsSync(meshReplicaPath("s1")));
    assert.ok(env.pushed.some((p) => p.method === "peer.session.delete" && p.params.sessionId === "s1"));

    // Inbound peer.session.delete also deletes and emits onPeerDeleted.
    await svc.extras["peer.session.delete"]("host-a", { sessionId: "s2" });
    assert.deepEqual(peerDeleted, ["s2"]);
  } finally {
    svc.stop();
    env.dispose();
  }
});
