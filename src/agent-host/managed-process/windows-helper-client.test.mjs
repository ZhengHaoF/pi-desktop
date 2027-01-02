import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import { boundHelperStderrDiagnostic, WindowsJobProcessBackend } from "./windows-helper-client.ts";
import {
  WINDOWS_HELPER_KIND,
  WindowsHelperFrameDecoder,
  encodeWindowsHelperJson,
} from "../../shared/node/windows-helper-codec.ts";

const BUILD_ID = "test-build";

/**
 * Minimal stand-in for the native helper process: it answers the host handshake
 * frames and lets a test push stderr text and lifecycle transitions.
 */
class FakeHelperChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  exitCode = null;
  signalCode = null;
  closed = false;
  #decoder = new WindowsHelperFrameDecoder();
  #sequence = 0;

  constructor() {
    super();
    this.stdin.on("data", (chunk) => {
      for (const frame of this.#decoder.push(chunk)) this.#onControl(frame);
    });
    this.sendFrame(WINDOWS_HELPER_KIND.hello, {
      protocolVersion: 1,
      buildId: BUILD_ID,
      arch: "x64",
      provenance: "release-authoritative",
      capabilities: ["job", "two-phase", "owner-watchdog", "reaper"],
    });
  }

  sendFrame(kind, value) {
    this.#sequence += 1;
    this.stdout.write(encodeWindowsHelperJson(kind, this.#sequence, value));
  }

  kill() {
    this.finish(1);
  }

  finish(code) {
    if (this.closed) return;
    this.closed = true;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, null);
  }

  #onControl(frame) {
    if (frame.kind === WINDOWS_HELPER_KIND.bootstrap) {
      const bootstrap = JSON.parse(frame.payload.toString("utf8"));
      this.sendFrame(WINDOWS_HELPER_KIND.prepared, {
        helperPid: 4_242,
        helperStartFingerprint: "1700000000123",
        jobName: bootstrap.jobName,
        helperBuildId: BUILD_ID,
        nonce: bootstrap.nonce,
        hostInstanceId: bootstrap.hostInstanceId,
      });
    }
    if (frame.kind === WINDOWS_HELPER_KIND.commit) this.pendingCommit = frame;
  }
}

async function createBackend() {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "pi-helper-client-")));
  const executable = path.join(directory, "pi-managed-process-helper.exe");
  const bytes = Buffer.from("not a real helper", "utf8");
  await writeFile(executable, bytes);
  const descriptor = {
    path: executable,
    protocolVersion: 1,
    buildId: BUILD_ID,
    arch: "x64",
    provenance: "release-authoritative",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const child = new FakeHelperChild();
  let markSpawned;
  const spawned = new Promise((resolve) => {
    markSpawned = resolve;
  });
  // Listeners are attached synchronously after the factory returns, so tests
  // wait for `spawned` before changing the helper's streams.
  const backend = new WindowsJobProcessBackend(descriptor, () => {
    markSpawned();
    return child;
  });
  const events = [];
  backend.onEvent((event) => events.push(event));
  return { backend, child, events, directory, spawned };
}

function prepareInput(directory) {
  return {
    processId: "proc-diagnostic",
    runId: "run-diagnostic",
    cwd: directory,
    command: "bash -lc 'sleep 1'",
    shell: {
      executable: "C:\\Program Files\\Git\\bin\\bash.exe",
      argvPrefix: [],
      cwdSemantics: "native",
    },
    context: { shellEnv: { PATH: "C:\\Windows" } },
    owner: {
      version: 1,
      mainPid: 4_244,
      mainStartFingerprint: "1700000000122",
      mainImagePath: "C:\\Pi\\Pi.exe",
      hostPid: 4_245,
      hostStartFingerprint: "1700000000124",
      hostImagePath: "C:\\Pi\\Pi.exe",
      hostInstanceId: randomUUID(),
    },
  };
}

async function settle() {
  await nextTurn();
  await delay(5);
}

test("helper stderr diagnostics are single-line, control-free and bounded", () => {
  assert.equal(boundHelperStderrDiagnostic(Buffer.from(" \u0000\t\r\n ")), undefined);
  assert.equal(boundHelperStderrDiagnostic("a\u0007b\r\nc\u009bd"), "a b c d");
  const bounded = boundHelperStderrDiagnostic("x".repeat(900));
  assert.ok(bounded.length <= 510, `bounded diagnostic was ${bounded.length} chars`);
  assert.ok(bounded.startsWith("x".repeat(500)));
  const control = [...bounded].filter((character) => {
    const code = character.codePointAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
  assert.deepEqual(control, []);
});

test("helper stderr tail is kept when the helper closes without an exit frame", async () => {
  const { backend, child, events, directory, spawned } = await createBackend();
  const pending = backend.prepare(prepareInput(directory)).catch((error) => error);
  await spawned;
  child.stderr.write(Buffer.from("thread 'main' panicked at src/main.rs:42:\n\u0007called `unwrap`\n"));
  child.finish(1);
  assert.match((await pending).message, /Windows helper exited with code 1/u);
  await settle();

  const diagnostic = events.find((event) => event.type === "diagnostic");
  assert.ok(diagnostic, "helper stderr must reach the process record");
  assert.equal(diagnostic.source, "helper-stderr");
  assert.equal(diagnostic.text, "thread 'main' panicked at src/main.rs:42: called `unwrap`");

  const exit = events.find((event) => event.type === "exit");
  assert.deepEqual(exit.exit, { code: null, reason: "host-failure" });
  assert.ok(events.indexOf(diagnostic) < events.indexOf(exit), "stderr must be reported before the exit event");
});

test("helper stderr tail is reported for a host-failure exit frame too", async () => {
  const { backend, child, events, directory } = await createBackend();
  await backend.prepare(prepareInput(directory));
  child.stderr.write(Buffer.from("owner_lost: control-stdin-eof\n"));
  child.sendFrame(WINDOWS_HELPER_KIND.exit, { code: null, reason: "host-failure" });
  await settle();

  const exit = events.find((event) => event.type === "exit");
  assert.deepEqual(exit.exit, { code: null, reason: "host-failure" });

  child.finish(0);
  await settle();
  const diagnostic = events.find((event) => event.type === "diagnostic");
  assert.ok(diagnostic);
  assert.equal(diagnostic.text, "owner_lost: control-stdin-eof");
});

test("a clean exit frame does not add a helper stderr diagnostic", async () => {
  const { backend, child, events, directory } = await createBackend();
  await backend.prepare(prepareInput(directory));
  child.stderr.write(Buffer.from("harmless note\n"));
  child.sendFrame(WINDOWS_HELPER_KIND.exit, { code: 0, reason: "exit" });
  await settle();
  child.finish(0);
  await settle();

  assert.deepEqual(events.find((event) => event.type === "exit").exit, { code: 0, reason: "exit" });
  assert.equal(
    events.some((event) => event.type === "diagnostic"),
    false,
  );
});

test("helper stderr beyond the limit still fails the backend with a bounded tail", async () => {
  const { backend, child, events, directory, spawned } = await createBackend();
  const pending = backend.prepare(prepareInput(directory)).catch((error) => error);
  await spawned;
  child.stderr.write(Buffer.alloc(4_200, 0x7a));
  const error = await pending;
  assert.match(error.message, /Windows helper stderr exceeded its diagnostic limit/);
  await settle();

  const failure = events.find((event) => event.type === "error");
  assert.equal(failure.subcode, "WINDOWS_HELPER_BACKEND_FAILED");
  assert.match(failure.message, /diagnostic limit/u);

  const diagnostic = events.find((event) => event.type === "diagnostic");
  assert.ok(diagnostic, "the tail must survive the limit failure");
  assert.ok(diagnostic.text.length <= 510, `bounded diagnostic was ${diagnostic.text.length} chars`);
  assert.match(diagnostic.text, /^z+ …$/u);
});
