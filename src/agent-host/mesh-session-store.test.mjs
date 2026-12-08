/**
 * Mesh session store: replica path safety, header-validated appends, index
 * roundtrip and corruption tolerance. Real fs under a temp desktop data root.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  appendReplicaChunk,
  assertMeshSessionId,
  meshReplicaPath,
  meshSessionsRoot,
  readJsonlHeaderId,
  readMeshIndex,
  resetReplica,
  writeMeshIndex,
} from "./mesh-session-store.ts";

function withRoot(fn) {
  const root = mkdtempSync(path.join(tmpdir(), "mesh-store-"));
  const prev = process.env.PI_DESKTOP_USER_DATA;
  process.env.PI_DESKTOP_USER_DATA = root;
  try {
    return fn(root);
  } finally {
    if (prev === undefined) delete process.env.PI_DESKTOP_USER_DATA;
    else process.env.PI_DESKTOP_USER_DATA = prev;
    rmSync(root, { recursive: true, force: true });
  }
}

const header = (id) => Buffer.from(`${JSON.stringify({ type: "session", id, cwd: "/x", version: 3 })}\n`, "utf8");
const entry = (id, over = {}) => ({
  sessionId: id,
  projectId: "p",
  originHostId: "host-a",
  syncedSize: 10,
  originSize: 10,
  modified: "2026-01-01T00:00:00Z",
  state: "synced",
  ...over,
});

test("session ids are file-name safe", () => {
  assertMeshSessionId("abc-123_X");
  for (const bad of ["", "../evil", "a/b", "a\\b", ".hidden", "x".repeat(129), "a b"]) {
    assert.throws(() => assertMeshSessionId(bad), /invalid session id/);
  }
  assert.throws(() => meshReplicaPath("../evil"), /invalid session id/);
});

test("append validates the header on first write and on later appends", () => {
  withRoot(() => {
    appendReplicaChunk("s1", header("s1"));
    appendReplicaChunk("s1", Buffer.from('{"type":"message"}\n', "utf8"));
    const file = meshReplicaPath("s1");
    assert.ok(readFileSync(file, "utf8").includes('"message"'));
    assert.equal(readJsonlHeaderId(file), "s1");
    // A first chunk without the matching session header is refused.
    assert.throws(() => appendReplicaChunk("s2", header("other")), /header mismatch/);
    assert.throws(() => appendReplicaChunk("s3", Buffer.from('{"type":"message"}\n')), /header mismatch/);
    // An existing replica with a different header refuses further appends.
    writeFileSync(meshReplicaPath("s4"), header("other"));
    assert.throws(() => appendReplicaChunk("s4", Buffer.from("x\n")), /header mismatch/);
  });
});

test("index roundtrips atomically and tolerates corruption", () => {
  withRoot(() => {
    assert.deepEqual(readMeshIndex(), []);
    writeMeshIndex([entry("s1"), entry("s2", { state: "syncing" })]);
    const back = readMeshIndex();
    assert.equal(back.length, 2);
    assert.equal(back[0].sessionId, "s1");
    assert.equal(back[1].state, "syncing");
    assert.ok(!existsSync(path.join(meshSessionsRoot(), "index.json.tmp")), "tmp file renamed away");
    writeFileSync(path.join(meshSessionsRoot(), "index.json"), "{corrupt");
    assert.deepEqual(readMeshIndex(), []);
    writeFileSync(path.join(meshSessionsRoot(), "index.json"), JSON.stringify([{ bogus: true }, entry("s3")]));
    assert.deepEqual(
      readMeshIndex().map((e) => e.sessionId),
      ["s3"],
      "invalid entries filtered",
    );
  });
});

test("reset removes the replica and is idempotent", () => {
  withRoot(() => {
    appendReplicaChunk("s1", header("s1"));
    assert.ok(existsSync(meshReplicaPath("s1")));
    resetReplica("s1");
    assert.ok(!existsSync(meshReplicaPath("s1")));
    resetReplica("s1");
  });
});
