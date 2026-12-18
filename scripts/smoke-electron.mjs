#!/usr/bin/env node
/**
 * Smoke test: launch Electron and a hidden renderer, connect to the Host over
 * MessagePort, and verify
 * ping, sessions, Worktree conflict handling, Git status, directory watching,
 * exact binary download, and safe Skill editing.
 */
import { spawn, spawnSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "path";
import { fileURLToPath } from "url";
import {
  assertSuccessfulSpawn,
  resolveElectronBinary,
  resolvePackageFile,
  terminateProcessTree,
} from "./process-utils.mjs";
import { parseSmokeOnlyArgs, readSmokeScenarioNames } from "./smoke-scenarios.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Validate --only against the scenario registry before building or launching
// Electron, so a typo fails in milliseconds instead of after a full build.
let onlyScenarios;
try {
  onlyScenarios = parseSmokeOnlyArgs(process.argv.slice(2), readSmokeScenarioNames(root));
} catch (error) {
  console.error(`smoke: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
const executionRecovery = process.argv.includes("--execution-recovery") || onlyScenarios.includes("execution-recovery");
const main = path.join(root, ".artifacts", "smoke", "main.js");

const tsupCli = resolvePackageFile(root, "tsup", "dist/cli-default.js");
assertSuccessfulSpawn(
  spawnSync(process.execPath, [tsupCli, "--config", "tsup.smoke.config.ts"], { cwd: root, stdio: "inherit" }),
  "smoke build",
);

if (!existsSync(main)) {
  console.error(`Smoke build did not produce ${main}; rerun npm run build:smoke for diagnostics.`);
  process.exit(1);
}

const electronBin = resolveElectronBinary(root);
const smokeUserData = mkdtempSync(path.join(tmpdir(), "pi-desktop-smoke-"));
const smokeAgentDir = path.join(smokeUserData, "pi-agent");
mkdirSync(smokeAgentDir, { recursive: true, mode: 0o700 });
let smokeUserDataRemoved = false;

function removeSmokeUserData() {
  if (smokeUserDataRemoved) return;
  smokeUserDataRemoved = true;
  rmSync(smokeUserData, { recursive: true, force: true });
}

// Exercise Electron's environment transport even on runners without Git
// overrides of their own. Losing the empty value makes git.status fail.
const gitConfigIndex = Number(process.env.GIT_CONFIG_COUNT ?? 0);
const child = spawn(electronBin, [main], {
  cwd: root,
  env: {
    ...process.env,
    GIT_CONFIG_COUNT: String(gitConfigIndex + 1),
    [`GIT_CONFIG_KEY_${gitConfigIndex}`]: "pi-desktop.smoke",
    [`GIT_CONFIG_VALUE_${gitConfigIndex}`]: "",
    ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
    PI_DESKTOP_SMOKE_USER_DATA: smokeUserData,
    PI_CODING_AGENT_DIR: smokeAgentDir,
    PI_DESKTOP_RUNTIME_PROBE_NODE: process.execPath,
    PI_DESKTOP_EXECUTION_RECOVERY: executionRecovery ? "1" : undefined,
    PI_DESKTOP_SMOKE_ONLY: onlyScenarios.length > 0 ? onlyScenarios.join(",") : undefined,
  },
  stdio: "inherit",
  detached: process.platform !== "win32",
});

const timer = setTimeout(
  () => {
    console.error("smoke timeout");
    terminateProcessTree(child);
    removeSmokeUserData();
    process.exit(1);
  },
  // The MCP presentation matrix covers 12 language/theme/width combinations;
  // hidden-window animation frames on Windows alone can take over 45 seconds.
  // The recovery scenario adds three crash/restart cycles plus the panel-tab
  // pointer sequence; on a loaded machine the full pass approaches four minutes.
  executionRecovery ? 240_000 : 120_000,
);

child.on("error", (error) => {
  clearTimeout(timer);
  removeSmokeUserData();
  console.error(`smoke Electron failed to start: ${error.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  clearTimeout(timer);
  removeSmokeUserData();
  if (signal) console.error(`smoke Electron terminated by signal ${signal}`);
  process.exit(code ?? 1);
});
