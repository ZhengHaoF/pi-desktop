import assert from "node:assert/strict";
import test from "node:test";

import {
  collectPnpmProductionGraph,
  getPnpmLockedEntries,
  getPnpmRootDependencies,
  hasPnpmLockedVersion,
  parsePnpmLockfile,
  parsePnpmSnapshotKey,
  stripPnpmPeerSuffix,
} from "./pnpm-lockfile.mjs";

test("parsePnpmSnapshotKey handles scoped, unscoped, and peer-suffixed keys", () => {
  assert.deepEqual(parsePnpmSnapshotKey("semver@7.8.6"), {
    name: "semver",
    version: "7.8.6",
    packageKey: "semver@7.8.6",
  });
  assert.deepEqual(parsePnpmSnapshotKey("@earendil-works/pi-ai@1.12.0(zod@4.6.7)(ws@8.22.1)"), {
    name: "@earendil-works/pi-ai",
    version: "1.12.0",
    packageKey: "@earendil-works/pi-ai@1.12.0",
  });
  assert.equal(stripPnpmPeerSuffix("1.12.0(zod@4.6.7)"), "1.12.0");
  assert.equal(stripPnpmPeerSuffix("7.8.6"), "7.8.6");
});

test("parsePnpmLockfile parses v9 lockfiles and rejects older versions", () => {
  const parsed = parsePnpmLockfile(`
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '@earendil-works/pi-ai':
        specifier: 1.12.0
        version: 1.12.0(zod@4.6.7)
packages:
  '@earendil-works/pi-ai@1.12.0':
    resolution: {integrity: sha512-YWxwaGE=}
snapshots:
  '@earendil-works/pi-ai@1.12.0(zod@4.6.7)': {}
`);
  assert.deepEqual(getPnpmRootDependencies(parsed), { "@earendil-works/pi-ai": "1.12.0" });
  assert.equal(hasPnpmLockedVersion(parsed, "@earendil-works/pi-ai", "1.12.0"), true);
  assert.equal(hasPnpmLockedVersion(parsed, "@earendil-works/pi-ai", "1.10.0"), false);
  assert.equal(getPnpmLockedEntries(parsed, "@earendil-works/pi-ai").length, 1);
  assert.throws(() => parsePnpmLockfile("lockfileVersion: '6.0'\n"), /lockfileVersion 9\.x/);
});

test("collectPnpmProductionGraph follows production deps and filters target-incompatible optionals", () => {
  const lockfile = {
    lockfileVersion: "9.0",
    importers: {
      ".": {
        dependencies: { alpha: { specifier: "1.0.0", version: "1.0.0" } },
        devDependencies: { ignored: { specifier: "1.0.0", version: "1.0.0" } },
      },
    },
    packages: {
      "alpha@1.0.0": { resolution: { integrity: "sha512-YWxwaGE=" } },
      "beta@2.0.0": { resolution: { integrity: "sha256-YmV0YQ==" } },
      "darwin@1.0.0": { os: ["darwin"] },
      "windows@1.0.0": { os: ["win32"], cpu: ["x64"] },
      "ignored@1.0.0": {},
    },
    snapshots: {
      "alpha@1.0.0": {
        dependencies: { beta: "2.0.0" },
        optionalDependencies: { darwin: "1.0.0", windows: "1.0.0" },
      },
      "beta@2.0.0": {},
      "darwin@1.0.0": {},
      "windows@1.0.0": {},
      "ignored@1.0.0": {},
    },
  };
  const graph = collectPnpmProductionGraph(lockfile, { os: "win32", cpu: "x64" });
  assert.deepEqual(graph.rootSnapshotKeys, ["alpha@1.0.0"]);
  assert.deepEqual([...graph.nodes.keys()].sort(), ["alpha@1.0.0", "beta@2.0.0", "windows@1.0.0"]);
  assert.deepEqual(graph.nodes.get("alpha@1.0.0").dependsOn, ["beta@2.0.0", "windows@1.0.0"]);
});
