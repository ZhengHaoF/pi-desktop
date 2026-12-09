/**
 * Shell runner bounds: real output, hard timeout, and abort reaching the
 * process tree. These are the guarantees the peer plane relies on when it
 * hands a command to another machine.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createPeerShellRunner } from "./peer-shell.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const shell = process.platform === "win32" ? "powershell" : "bash";
const echo = process.platform === "win32" ? "Write-Output peer-ok" : "echo peer-ok";
const slow = process.platform === "win32" ? "Start-Sleep -Seconds 30" : "sleep 30";

test("runs a command, captures both streams and the exit code", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-peer-shell-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runner = createPeerShellRunner();
  const result = await runner.run({ shell, command: echo, cwd });
  if (result.unavailable) {
    t.skip(`no ${shell} binary on this machine`);
    return;
  }
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /peer-ok/);
  assert.equal(result.timedOut, false);
  assert.equal(result.aborted, false);
  assert.equal(runner.runningCount(), 0, "a finished run leaves nothing registered");
});

test("a non-zero exit code is reported, not thrown", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-peer-shell-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runner = createPeerShellRunner();
  const failing = process.platform === "win32" ? "exit 3" : "exit 3";
  const result = await runner.run({ shell, command: failing, cwd });
  if (result.unavailable) {
    t.skip(`no ${shell} binary on this machine`);
    return;
  }
  assert.equal(result.exitCode, 3);
});

test("abort kills a running command and marks the result", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-peer-shell-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runner = createPeerShellRunner();
  const run = runner.run({ shell, command: slow, cwd, requestId: "call-1" });
  // Give the child a moment to actually start, then abort it by request id.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const accepted = runner.abort("call-1");
  const result = await run;
  if (result.unavailable) {
    t.skip(`no ${shell} binary on this machine`);
    return;
  }
  assert.equal(accepted, true);
  assert.equal(result.aborted, true);
  assert.equal(result.timedOut, false);
});

test("the deadline kills the tree even when the caller never aborts", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-peer-shell-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const runner = createPeerShellRunner();
  const result = await runner.run({ shell, command: slow, cwd, timeoutMs: 1_000 });
  if (result.unavailable) {
    t.skip(`no ${shell} binary on this machine`);
    return;
  }
  assert.equal(result.timedOut, true);
});

test("a missing shell binary is flagged instead of hanging", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-peer-shell-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { EventEmitter } = await import("node:events");
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = null;
    child.stderr = null;
    child.pid = undefined;
    setImmediate(() => {
      const error = Object.assign(new Error("spawn bash ENOENT"), { code: "ENOENT" });
      child.emit("error", error);
    });
    return child;
  };
  const runner = createPeerShellRunner({ platform: "linux", spawnProcess: fakeSpawn });
  const result = await runner.run({ shell: "bash", command: "echo hi", cwd });
  assert.equal(result.unavailable, true);
  assert.match(result.stderr, /ENOENT/);
});

test("resolveShell supplies toolchain binary, arguments, and environment overrides", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-peer-shell-resolve-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { EventEmitter } = await import("node:events");
  const seen = [];
  const fakeSpawn = (file, args, opts) => {
    seen.push({ file, args, env: opts.env });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 42;
    setImmediate(() => child.emit("close", 0));
    return child;
  };
  const runner = createPeerShellRunner({
    platform: "win32",
    spawnProcess: fakeSpawn,
    resolveShell: (name, command) => ({
      file: `C:\\Tools\\Git\\bin\\${name === "bash" ? "bash.exe" : "pwsh.exe"}`,
      args: ["-lc", command],
      env: { CUSTOM_GIT_ENV: "yes" },
    }),
  });
  const result = await runner.run({ shell: "bash", command: "git --version", cwd });
  assert.equal(result.exitCode, 0);
  assert.equal(seen[0].file, "C:\\Tools\\Git\\bin\\bash.exe");
  assert.deepEqual(seen[0].args, ["-lc", "git --version"]);
  assert.equal(seen[0].env.CUSTOM_GIT_ENV, "yes");
});
