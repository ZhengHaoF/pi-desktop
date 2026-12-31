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
import {
  addPeerToPeerPlane,
  PEER_PLANE_MAX_PEERS,
  removePeerFromPeerPlane,
  setPeerDevicePolicy,
  setPeerPlaneSecurity,
  setPeerProjectPolicy,
  syncAccountPeersInPeerPlane,
} from "./peer-plane-config.ts";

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
  assert.equal(
    parsePeerPlaneConfig({
      peers: [{ hostId: "host-b", e2eePublicKey: Buffer.alloc(16, 1).toString("base64url") }],
    }),
    undefined,
  );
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

test("addPeerToPeerPlane writes a new pin and keeps existing roots and switches", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-config-"));
  try {
    writeFileSync(
      path.join(directory, PEER_PLANE_FILE),
      JSON.stringify({
        peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY, label: "VM" }],
        roots: ["/srv/app"],
        allow: { write: false },
      }),
    );
    const config = addPeerToPeerPlane(directory, {
      hostId: "host-c",
      label: "  LAPTOP  ",
      e2eePublicKey: OTHER_KEY,
    });
    assert.deepEqual(
      config.peers.map((peer) => [peer.hostId, peer.label]),
      [
        ["host-b", "VM"],
        ["host-c", "LAPTOP"],
      ],
    );
    assert.deepEqual(config.roots, ["/srv/app"]);
    assert.deepEqual(config.allow, { write: false });
    // The persisted file matches what was returned.
    assert.deepEqual(loadPeerPlaneConfig(directory), config);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("addPeerToPeerPlane refuses a rotated key and caps the peer list", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-config-"));
  try {
    writeFileSync(
      path.join(directory, PEER_PLANE_FILE),
      JSON.stringify({ peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY }] }),
    );
    assert.throws(() => addPeerToPeerPlane(directory, { hostId: "host-b", e2eePublicKey: OTHER_KEY }), /different key/);

    const full = Array.from({ length: PEER_PLANE_MAX_PEERS }, (_, index) => ({
      hostId: `host-${index}`,
      e2eePublicKey: VALID_KEY,
    }));
    writeFileSync(path.join(directory, PEER_PLANE_FILE), JSON.stringify({ peers: full }));
    assert.throws(() => addPeerToPeerPlane(directory, { hostId: "host-new", e2eePublicKey: OTHER_KEY }), /At most/);
    // Re-labeling an existing host is not blocked by the cap.
    assert.equal(
      addPeerToPeerPlane(directory, { hostId: "host-1", label: "renamed", e2eePublicKey: VALID_KEY }).peers[1]?.label,
      "renamed",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("addPeerToPeerPlane refuses to overwrite a malformed file", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-config-"));
  try {
    writeFileSync(path.join(directory, PEER_PLANE_FILE), "{ broken");
    assert.throws(
      () => addPeerToPeerPlane(directory, { hostId: "host-b", e2eePublicKey: VALID_KEY }),
      /not valid JSON/,
    );
    assert.equal(loadPeerPlaneConfig(directory), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("removePeerFromPeerPlane keeps the plane until the last peer is gone", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-config-"));
  try {
    writeFileSync(
      path.join(directory, PEER_PLANE_FILE),
      JSON.stringify({
        peers: [
          { hostId: "host-b", e2eePublicKey: VALID_KEY },
          { hostId: "host-c", e2eePublicKey: OTHER_KEY },
        ],
        roots: ["/srv/app"],
      }),
    );
    assert.equal(removePeerFromPeerPlane(directory, "missing"), false);
    assert.equal(removePeerFromPeerPlane(directory, "host-b"), true);
    const afterOne = loadPeerPlaneConfig(directory);
    assert.deepEqual(
      afterOne?.peers.map((peer) => peer.hostId),
      ["host-c"],
    );
    assert.deepEqual(afterOne?.roots, ["/srv/app"]);
    assert.equal(removePeerFromPeerPlane(directory, "host-c"), true);
    assert.equal(loadPeerPlaneConfig(directory), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("setPeerPlaneSecurity updates global switches and preserves write approval", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-config-"));
  try {
    assert.throws(
      () => setPeerPlaneSecurity(directory, { allowWrite: true, allowShell: true, requireShellApproval: true }),
      /Link a computer/,
    );
    writeFileSync(
      path.join(directory, PEER_PLANE_FILE),
      JSON.stringify({
        peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY }],
        roots: ["/srv/app"],
        allow: { write: false, shell: true },
        requireApproval: { write: true, shell: false },
      }),
    );
    const config = setPeerPlaneSecurity(directory, {
      allowWrite: true,
      allowShell: false,
      requireShellApproval: true,
    });
    assert.deepEqual(config.allow, { write: true, shell: false });
    // write approval is not controlled by this surface and must survive.
    assert.deepEqual(config.requireApproval, { write: true, shell: true });
    assert.deepEqual(config.roots, ["/srv/app"]);
    assert.deepEqual(loadPeerPlaneConfig(directory)?.allow, { write: true, shell: false });
    const withHistory = setPeerPlaneSecurity(directory, {
      allowWrite: true,
      allowShell: true,
      requireShellApproval: false,
      allowSessionHistory: false,
      allowSessionWrite: false,
    });
    assert.deepEqual(withHistory.allow, {
      write: true,
      shell: true,
      sessionHistory: false,
      sessionWrite: false,
    });
    assert.deepEqual(loadPeerPlaneConfig(directory)?.allow, withHistory.allow);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("parses and updates per-device and per-project policy overrides while preserving them across global edits", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-policy-config-"));
  try {
    addPeerToPeerPlane(directory, { hostId: "host-b", e2eePublicKey: VALID_KEY, label: "WORK" });
    const withDevice = setPeerDevicePolicy(directory, "host-b", {
      allow: { shell: true },
      requireApproval: { shell: false },
    });
    assert.deepEqual(withDevice.peers[0].policy, {
      allow: { shell: true },
      requireApproval: { shell: false },
    });

    const withProject = setPeerProjectPolicy(directory, "proj:alpha", {
      allow: { write: false },
      requireApproval: { shell: true },
    });
    assert.deepEqual(withProject.projectPolicies?.["proj:alpha"], {
      allow: { write: false },
      requireApproval: { shell: true },
    });

    // Global security updates must keep per-device and per-project overrides intact.
    const afterGlobal = setPeerPlaneSecurity(directory, {
      allowWrite: true,
      allowShell: true,
      requireShellApproval: true,
    });
    assert.deepEqual(afterGlobal.peers[0].policy, {
      allow: { shell: true },
      requireApproval: { shell: false },
    });
    assert.deepEqual(afterGlobal.projectPolicies?.["proj:alpha"], {
      allow: { write: false },
      requireApproval: { shell: true },
    });

    // Clearing overrides drops empty containers.
    assert.equal(setPeerDevicePolicy(directory, "host-b", null).peers[0].policy, undefined);
    assert.equal(setPeerProjectPolicy(directory, "proj:alpha", null).projectPolicies, undefined);

    // Malformed overrides fail closed on load.
    assert.equal(
      parsePeerPlaneConfig({
        peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY, policy: { allow: { shell: "yes" } } }],
      }),
      undefined,
    );
    assert.equal(
      parsePeerPlaneConfig({
        peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY }],
        projectPolicies: { "": { allow: { write: false } } },
      }),
      undefined,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("syncAccountPeersInPeerPlane adds same-account hosts and preserves manual pins and policy", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-account-sync-"));
  try {
    writeFileSync(
      path.join(directory, PEER_PLANE_FILE),
      JSON.stringify({
        peers: [
          { hostId: "host-manual", e2eePublicKey: VALID_KEY, label: "OFFICE", source: "manual" },
          { hostId: "host-account", e2eePublicKey: OTHER_KEY, label: "OLD", source: "account" },
        ],
        roots: ["/srv/app"],
        label: "WORK",
        allow: { write: false, shell: true, sessionHistory: false },
        requireApproval: { write: true, shell: false },
        projectPolicies: { "proj:alpha": { allow: { write: false } } },
      }),
    );
    setPeerDevicePolicy(directory, "host-account", { requireApproval: { shell: false } });

    const config = syncAccountPeersInPeerPlane(directory, [
      { hostId: "host-account", label: "NEW", e2eePublicKey: VALID_KEY },
      { hostId: "host-second", label: "LAPTOP", e2eePublicKey: OTHER_KEY },
      { hostId: "host-manual", label: "SHOULD-NOT-OVERRIDE", e2eePublicKey: OTHER_KEY },
    ]);

    assert.ok(config);
    assert.deepEqual(
      config.peers.map((peer) => [peer.hostId, peer.label, peer.source]),
      [
        ["host-manual", "OFFICE", "manual"],
        ["host-account", "NEW", "account"],
        ["host-second", "LAPTOP", "account"],
      ],
    );
    // A rotating account key is accepted; the manual pin keeps its own key.
    const account = config.peers.find((peer) => peer.hostId === "host-account");
    assert.equal(account?.e2eePublicKey, VALID_KEY);
    assert.equal(config.peers.find((peer) => peer.hostId === "host-manual")?.e2eePublicKey, VALID_KEY);
    // Per-device override survives the account sync.
    assert.deepEqual(account?.policy, { requireApproval: { shell: false } });
    // Local machine configuration is untouched.
    assert.deepEqual(config.roots, ["/srv/app"]);
    assert.equal(config.label, "WORK");
    assert.deepEqual(config.allow, { write: false, shell: true, sessionHistory: false });
    assert.deepEqual(config.requireApproval, { write: true, shell: false });
    assert.deepEqual(config.projectPolicies, { "proj:alpha": { allow: { write: false } } });
    assert.deepEqual(loadPeerPlaneConfig(directory), config);

    // A second sync with one account host removed drops only that entry.
    const afterRemoval = syncAccountPeersInPeerPlane(directory, [{ hostId: "host-account", e2eePublicKey: VALID_KEY }]);
    assert.deepEqual(
      afterRemoval?.peers.map((peer) => peer.hostId),
      ["host-manual", "host-account"],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("syncAccountPeersInPeerPlane removes the file when no peer remains", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "pi-peer-account-empty-"));
  try {
    syncAccountPeersInPeerPlane(directory, [{ hostId: "host-account", e2eePublicKey: VALID_KEY }]);
    assert.deepEqual(
      loadPeerPlaneConfig(directory)?.peers.map((peer) => peer.hostId),
      ["host-account"],
    );

    // Logging out removes the last (account-only) peer and with it the file.
    assert.equal(syncAccountPeersInPeerPlane(directory, []), undefined);
    assert.equal(loadPeerPlaneConfig(directory), undefined);

    // An existing manual pin survives an empty account list.
    writeFileSync(
      path.join(directory, PEER_PLANE_FILE),
      JSON.stringify({ peers: [{ hostId: "host-manual", e2eePublicKey: OTHER_KEY }] }),
    );
    const config = syncAccountPeersInPeerPlane(directory, []);
    assert.deepEqual(
      config?.peers.map((peer) => peer.hostId),
      ["host-manual"],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("peer parsing rejects an unknown source but accepts missing source (legacy files)", () => {
  assert.equal(
    parsePeerPlaneConfig({
      peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY, source: "cloud" }],
    }),
    undefined,
  );
  assert.equal(
    parsePeerPlaneConfig({ peers: [{ hostId: "host-b", e2eePublicKey: VALID_KEY }] })?.peers[0]?.source,
    undefined,
  );
});
