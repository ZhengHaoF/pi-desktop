import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const launcher = path.join(root, "scripts", "smoke-electron.mjs");

function runLauncher(args) {
  return spawnSync(process.execPath, [launcher, ...args], { cwd: root, encoding: "utf8", timeout: 30_000 });
}

test("smoke launcher rejects an unknown --only scenario before building", () => {
  const result = runLauncher(["--only", "bogus"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /Unknown smoke scenario "bogus"\. Valid scenarios: host, renderer, panel, mcp, execution-recovery/,
  );
});

test("smoke launcher rejects --only without a value and empty comma selections", () => {
  const missing = runLauncher(["--only"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--only requires a scenario name/);

  const empty = runLauncher(["--only=host,,panel"]);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /non-empty scenario name/);
});
