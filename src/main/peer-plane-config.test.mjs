/**
 * Peer plane file parsing: strict shape, pinned keys, absolute roots, and a
 * missing/garbage file never producing a half-configured plane.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadPeerPlaneConfig, parsePeerPlaneConfig, PEER_PLANE_FILE } from "./peer-plane-config.ts";

const VALID_KEY = Buffer.alloc(32, 7).toString("base64url");
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64url");

test("parses a valid peer file and normalizes optional fields", () => {
  const config = parsePeerPlaneConfig({
    label: "  WORKSTATION  ",
    peers: [{ hostId: "host-b", label: " VM ", e2eePublicKey: VALID_KEY }],
    roots: ["/srv/app"],
  });
  assert.deepEqual(config, {
    peers: [{ hostId: "host-b", label: "VM", e2eePublicKey: VALID_KEY }],
    roots: ["/srv/app"],
    label: "WORKSTATION",
  });
});

test("parses the capability floor and approval switches, rejecting non-booleans", () => {
  const config = parsePeerPlaneConfig({
    peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY }],
    roots: ["/srv/app"],
    allow: { write: false },
    requireApproval: { shell: false, write: true },
  });
  assert.deepEqual(config?.allow, { write: false });
  assert.deepEqual(config?.requireApproval, { shell: false, write: true });

  // Present but malformed: the whole plane is disabled rather than half-applied.
  assert.equal(
    parsePeerPlaneConfig({
      peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY }],
      allow: true,
    }),
    undefined,
  );
  assert.equal(
    parsePeerPlaneConfig({
      peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY }],
      requireApproval: { shell: "yes" },
    }),
    undefined,
  );
});

test("rejects malformed entries instead of silently dropping them", () => {
  assert.equal(parsePeerPlaneConfig(null), undefined);
  assert.equal(parsePeerPlaneConfig({ peers: [] }), undefined);
  assert.equal(parsePeerPlaneConfig({ peers: [{ hostId: "host-b" }] }), undefined);
  assert.equal(parsePeerPlaneConfig({ peers: [{ hostId: "", e2eePublicKey: VALID_KEY }] }), undefined);
  // Not a canonical 32-byte base64url key.
  assert.equal(parsePeerPlaneConfig({ peers: [{ hostId: "host-b", e2eePublicKey: "short" }] }), undefined);
  // Duplicate ids would make "isPeer" ambiguous.
  assert.equal(
    parsePeerPlaneConfig({
      peers: [
        { hostId: "host-b", e2eePublicKey: VALID_KEY },
        { hostId: "host-b", e2eePublicKey: OTHER_KEY },
      ],
    }),
    undefined,
  );
  // Relative roots would resolve against the child's cwd, not the user's intent.
  assert.equal(
    parsePeerPlaneConfig({ peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY }], roots: ["relative/path"] }),
    undefined,
  );
});

test("loadPeerPlaneConfig treats a missing file as 'no peers'", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-config-"));
  try {
    assert.equal(loadPeerPlaneConfig(directory), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("loadPeerPlaneConfig ignores unreadable or oversized files", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-config-"));
  try {
    writeFileSync(path.join(directory, PEER_PLANE_FILE), "not json");
    assert.equal(loadPeerPlaneConfig(directory), undefined);

    mkdirSync(path.join(directory, "subdir"));
    assert.equal(loadPeerPlaneConfig(directory), undefined);

    // Injected read failure path.
    assert.equal(
      loadPeerPlaneConfig(directory, {
        readFileSync: () => {
          throw new Error("EACCES");
        },
      }),
      undefined,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("loadPeerPlaneConfig reads the real file", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-config-"));
  try {
    writeFileSync(
      path.join(directory, PEER_PLANE_FILE),
      JSON.stringify({ peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY }] }),
    );
    const config = loadPeerPlaneConfig(directory);
    assert.equal(config?.peers[0]?.hostId, "host-b");
    assert.equal(config?.peers[0]?.e2eePublicKey, VALID_KEY);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
