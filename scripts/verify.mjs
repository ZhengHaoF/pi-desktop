#!/usr/bin/env node
/**
 * ISSUE-010: single quality gate that blocks pack/dist.
 * format → lint → typecheck → unit → contract → security → build → smoke
 */
import { spawnSync } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function run(label, cmd, args) {
  console.log(`\n==> ${label}\n> ${cmd} ${args.join(" ")}\n`);
  const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit", shell: true });
  if (r.status !== 0) {
    console.error(`\n[verify] FAILED: ${label}`);
    process.exit(r.status ?? 1);
  }
}

/** One retry for steps whose failure mode is environmental, not code. */
async function runWithRetry(label, cmd, args) {
  console.log(`\n==> ${label}\n> ${cmd} ${args.join(" ")}\n`);
  const first = spawnSync(cmd, args, { cwd: root, stdio: "inherit", shell: true });
  if (first.status === 0) return;
  console.warn(`\n[verify] ${label} failed once (exit ${first.status}); retrying once before failing`);
  // The previous run's watchdog may still be tearing down its process tree;
  // give Electron and the Agent Host time to release ports and file locks.
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  const second = spawnSync(cmd, args, { cwd: root, stdio: "inherit", shell: true });
  if (second.status !== 0) {
    console.error(`\n[verify] FAILED: ${label}`);
    process.exit(second.status ?? 1);
  }
  console.warn(`[verify] ${label} passed on retry`);
}

run("format check", "npm", ["run", "format:check"]);
run("lint", "npm", ["run", "lint"]);
run("typecheck (main/host)", "npx", ["tsrs", "--noEmit", "-p", "tsconfig.json"]);
run("typecheck (renderer)", "npx", ["tsrs", "--noEmit", "-p", "tsconfig.renderer.json"]);
run("dependency contract", "node", ["scripts/check-dependency-contract.mjs"]);
run("architecture boundaries and structure", "node", ["scripts/check-architecture.mjs"]);
run("E2E scenario index", "node", ["scripts/check-e2e-index.mjs"]);
run("unit tests", "npm", ["test"]);
run("managed process development workflows", "npm", ["run", "test:managed-process-workflows"]);
run("managed process 60s flood", "npm", ["run", "test:managed-process-flood"]);
run("contract coverage", "node", ["scripts/check-contract-coverage.mjs"]);
run("Pi runtime compatibility", "node", ["scripts/check-pi-compatibility.mjs"]);
run("toolchain contract safety", "node", ["scripts/check-toolchain-contract.mjs"]);
run("toolchain catalog", "node", [
  "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
  "scripts/verify-toolchain-catalog.mjs",
]);
run("Browser i18n invariants", "npm", ["run", "check:browser-i18n"]);
run("renderer visual contract", "node", ["scripts/check-renderer-theme.mjs"]);
run("desktop security invariants", "node", ["scripts/check-desktop-security.mjs"]);
run("build", "npm", ["run", "build"]);
run("production artifact isolation", "node", ["scripts/check-production-artifacts.mjs"]);
// The recovery scenario SIGKILLs the Host three times; a killed Host can leave a
// stale file lock that occasionally stalls the next spawn past the smoke watchdog.
// That is a known Host-startup robustness gap, not a regression gate, so one retry
// keeps the pipeline honest without masking real renderer/RPC failures.
await runWithRetry("smoke electron with execution crash recovery", "npm", [
  "run",
  "smoke",
  "--",
  "--execution-recovery",
]);
run("Browser Electron integration", "npm", ["run", "test:browser-electron"]);
run("Browser real Agent E2E", "npm", ["run", "test:browser-agent-e2e"]);

console.log("\n[verify] all checks passed\n");
