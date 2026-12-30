import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runPluginWorker } from "./plugin-worker-client.ts";

const MARKER = "PI_DESKTOP_PLUGIN_WORKER_RESULT:";

function context(revision = 9) {
  return {
    inventoryRevision: revision,
    resolutionId: `resolution-${revision}`,
    cwd: process.cwd(),
    intent: "plugin-install",
    commands: {},
    nativeEnv: { PATH: process.env.PATH ?? "" },
    shellEnv: { PATH: process.env.PATH ?? "" },
  };
}

function fakeWorker(directory, responseExpression) {
  const file = path.join(directory, "worker.mjs");
  writeFileSync(
    file,
    `let input=""; for await (const chunk of process.stdin) input += chunk;\n` +
      `const request=JSON.parse(input);\n` +
      `const response=${responseExpression};\n` +
      `process.stdout.write("noise\\n${MARKER}" + Buffer.from(JSON.stringify(response)).toString("base64") + "\\n");\n`,
    "utf8",
  );
  return file;
}

test("runs Plugins in an isolated process with the selected npm command and revision", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-plugin-worker-"));
  // A desktop-launched test runner already carries this variable.
  const inheritedRevision = process.env.PI_DESKTOP_TOOLCHAIN_REVISION;
  try {
    const entryPath = fakeWorker(
      directory,
      `{ok:true,result:{packages:[],totals:{extensions:0,skills:0,prompts:0,themes:0},diagnostics:[{type:"warning",message:request.npmCommand.join("|")+":"+process.env.PI_DESKTOP_TOOLCHAIN_REVISION}]}}`,
    );
    const result = await runPluginWorker(
      { body: { action: "update", cwd: directory }, npmCommand: [process.execPath, "/npm-cli.js"] },
      context(12),
      { entryPath, execPath: process.execPath, timeoutMs: 5_000 },
    );
    assert.equal(result.diagnostics[0].message, `${process.execPath}|/npm-cli.js:12`);
    // The worker gets its own revision; the host process's environment is left as it was.
    assert.equal(process.env.PI_DESKTOP_TOOLCHAIN_REVISION, inheritedRevision);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("normalizes a worker npm ENOENT into TOOLCHAIN_NODE_REQUIRED", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-plugin-worker-error-"));
  try {
    const entryPath = fakeWorker(directory, `{ok:false,error:{code:"TOOLCHAIN_INTERNAL",message:"spawn npm ENOENT"}}`);
    await assert.rejects(
      runPluginWorker({ body: { action: "install", source: "npm:test", cwd: directory } }, context(), {
        entryPath,
        execPath: process.execPath,
        timeoutMs: 5_000,
      }),
      (error) => error.code === "TOOLCHAIN_NODE_REQUIRED" && error.capability === "js.npm",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("fails closed when the worker does not return a bounded protocol response", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-plugin-worker-protocol-"));
  try {
    const entryPath = path.join(directory, "worker.mjs");
    writeFileSync(entryPath, `process.stdout.write("not a response")`, "utf8");
    await assert.rejects(
      runPluginWorker({ body: { action: "update", cwd: directory } }, context(), {
        entryPath,
        execPath: process.execPath,
        timeoutMs: 5_000,
      }),
      (error) => error.code === "TOOLCHAIN_INTERNAL" && /without a result/.test(error.message),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Synchronous readiness gate: runPluginWorker starts its timeout clock only after spawnProcess
// returns, so blocking here until the worker reports its grandchild makes a short timeout
// deterministic regardless of Node/process startup speed (e.g. translated Linux x64).
const readinessCell = new Int32Array(new SharedArrayBuffer(4));
function waitForFile(file, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file) && Date.now() < deadline) Atomics.wait(readinessCell, 0, 0, 5);
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

test("timeout terminates the Plugin worker process tree before rejecting", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pi-plugin-worker-tree-"));
  const pidFile = path.join(directory, "grandchild.pid");
  const entryPath = path.join(directory, "worker.mjs");
  let grandchildPid;
  try {
    writeFileSync(
      entryPath,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        `const child = spawn(process.execPath, ["-e", ${JSON.stringify("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)")}], { stdio: "ignore" });`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        'process.on("SIGTERM", () => {});',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const pending = runPluginWorker({ body: { action: "update", cwd: directory } }, context(), {
      entryPath,
      execPath: process.execPath,
      spawnProcess: (...args) => {
        const child = spawn(...args);
        waitForFile(pidFile);
        return child;
      },
      // The gate above guarantees the grandchild exists before the clock starts, so the timeout
      // only needs to cover the already-running worker. Cleanup itself is unchanged: both
      // processes ignore SIGTERM, so termination must still escalate and kill the whole tree
      // (taskkill /T on Windows) before the rejection below is asserted.
      timeoutMs: 250,
      terminationGraceMs: 100,
    });
    await assert.rejects(pending, (error) => error.code === "TOOLCHAIN_INTERNAL" && /timed out/.test(error.message));
    grandchildPid = Number(readFileSync(pidFile, "utf8"));
    assert.equal(processExists(grandchildPid), false);
  } finally {
    if (grandchildPid && processExists(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        /* best-effort test cleanup */
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
});
