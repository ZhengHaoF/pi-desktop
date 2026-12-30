import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { pnpmInvocation, validateDependencyManifest, validateEsbuildTree } from "./check-dependency-contract.mjs";

test("dependency inspection uses the native pnpm launcher on Windows", () => {
  // An explicit empty path tests the fallback even when pnpm test sets npm_execpath.
  assert.deepEqual(pnpmInvocation("win32", ""), { command: "pnpm.cmd", args: [], shell: true });
  assert.deepEqual(pnpmInvocation("linux", ""), { command: "pnpm", args: [], shell: false });
  assert.deepEqual(pnpmInvocation("darwin", ""), { command: "pnpm", args: [], shell: false });
  // Non-pnpm execpaths (e.g. npm-cli.js) should fall back to pnpm instead of running npm.
  assert.deepEqual(pnpmInvocation("win32", import.meta.filename, "node.exe"), {
    command: "pnpm.cmd",
    args: [],
    shell: true,
  });
});

test("dependency inspection executes native pnpm binaries directly and JS entries via node", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-pnpm-exec-"));
  try {
    const pnpmExe = path.join(dir, "pnpm.exe");
    const pnpmCjs = path.join(dir, "pnpm.cjs");
    const pnpmCmd = path.join(dir, "pnpm.cmd");
    const pnpmBin = path.join(dir, "pnpm");
    for (const file of [pnpmExe, pnpmCjs, pnpmCmd, pnpmBin]) fs.writeFileSync(file, "");

    assert.deepEqual(pnpmInvocation("win32", pnpmExe, "node.exe"), { command: pnpmExe, args: [], shell: false });
    assert.deepEqual(pnpmInvocation("win32", pnpmCjs, "node.exe"), {
      command: "node.exe",
      args: [pnpmCjs],
      shell: false,
    });
    assert.deepEqual(pnpmInvocation("win32", pnpmCmd, "node.exe"), { command: "pnpm.cmd", args: [], shell: true });
    assert.deepEqual(pnpmInvocation("linux", pnpmBin, "node"), { command: pnpmBin, args: [], shell: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const validManifest = {
  private: true,
  engines: { node: ">=22.19.0 <23" },
  devDependencies: { "@types/node": "22.19.0", esbuild: "0.27.7" },
};

test("dependency manifest pins the supported Node and build toolchain", () => {
  assert.deepEqual(validateDependencyManifest(validManifest), []);
  const invalid = structuredClone(validManifest);
  invalid.private = false;
  invalid.engines.node = ">=22";
  invalid.devDependencies["@types/node"] = "^25";
  invalid.devDependencies.esbuild = "^0.27.7";
  assert.deepEqual(validateDependencyManifest(invalid), [
    'package.json must set "private": true',
    "Node engine must be bounded to supported Node 22",
    "@types/node must be exactly 22.19.0",
    "top-level esbuild must be exactly 0.27.7",
  ]);
});

test("tsup and bundle-require share the exact top-level esbuild", () => {
  assert.deepEqual(
    validateEsbuildTree([
      {
        devDependencies: {
          esbuild: { version: "0.27.7" },
          tsup: {
            dependencies: {
              esbuild: { version: "0.27.7" },
              "bundle-require": { dependencies: { esbuild: { version: "0.27.7" } } },
            },
          },
        },
      },
    ]),
    [],
  );
  assert.deepEqual(
    validateEsbuildTree({
      dependencies: {
        esbuild: { version: "0.27.8" },
        tsup: { dependencies: { esbuild: { version: "0.27.6" } } },
      },
    }),
    [
      "root build esbuild resolved to 0.27.8",
      "tsup build esbuild resolved to 0.27.6",
      "bundle-require build esbuild resolved to 0.27.8",
    ],
  );
});
