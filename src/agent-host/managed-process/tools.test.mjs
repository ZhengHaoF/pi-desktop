import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

// tools.ts reaches the browser session source through a bundled module graph;
// bundle it the same way sdk-projection.test.mjs does.
const {
  ManagedProcessError,
  ManagedProcessService,
  WindowsHelperError,
  applyManagedProcessOwnerIdentity,
  createManagedProcessToolDefinitions,
  setAgentSessionSource,
  toolError,
} = await importTestBundle("pi-managed-process-tools", {
  packages: "external",
  stdin: {
    contents: [
      'export { ManagedProcessError, ManagedProcessService } from "./service.ts";',
      'export { WindowsHelperError } from "./windows-helper-client.ts";',
      'export { applyManagedProcessOwnerIdentity } from "./owner-identity.ts";',
      'export { createManagedProcessToolDefinitions, toolError } from "./tools.ts";',
      'export { setAgentSessionSource } from "../session-source.ts";',
    ].join("\n"),
    resolveDir: import.meta.dirname,
    sourcefile: "managed-process-tools-entry.ts",
    loader: "ts",
  },
});

const STATIC_ONLY = /static_serve_start only to preview a static dist build/;
const NEVER_BYPASS = /never bypass containment/;

function containmentError(details) {
  return new ManagedProcessError(
    "PROCESS_CONTAINMENT_UNAVAILABLE",
    "Windows managed process helper could not prepare containment",
    details,
  );
}

function thrownMessage(error) {
  try {
    toolError(error);
  } catch (caught) {
    assert.ok(caught instanceof Error);
    assert.ok(!(caught instanceof ManagedProcessError), "toolError must surface a plain agent-facing Error");
    return caught.message;
  }
  assert.fail("toolError must throw for ManagedProcessError");
}

test("owner identity containment failures point at initialization/restart", () => {
  const message = thrownMessage(containmentError({ subcode: "OWNER_IDENTITY_UNAVAILABLE" }));
  assert.match(
    message,
    /^PROCESS_CONTAINMENT_UNAVAILABLE: Windows managed process helper could not prepare containment /,
  );
  assert.match(message, /\[subcode=OWNER_IDENTITY_UNAVAILABLE\]/);
  assert.match(message, /after Pi Desktop finishes initializing/);
  assert.match(message, /restart Pi Desktop/);
  assert.match(message, STATIC_ONLY);
  assert.match(message, NEVER_BYPASS);
});

test("helper integrity/missing containment failures point at Settings and reinstall", () => {
  for (const subcode of ["HELPER_INTEGRITY", "HELPER_INTEGRITY_FAILED", "HELPER_MISSING", "HELPER_PROTOCOL_MISMATCH"]) {
    const message = thrownMessage(containmentError({ subcode }));
    assert.match(message, new RegExp(`\\[subcode=${subcode}\\]`));
    assert.match(message, /Settings → Managed Processes/);
    assert.match(message, /rebuild\/reinstall Pi Desktop/);
    assert.match(message, STATIC_ONLY);
    assert.match(message, NEVER_BYPASS);
  }
});

test("backend-failed containment failures surface win32Code and AV/permission guidance", () => {
  const message = thrownMessage(containmentError({ subcode: "WINDOWS_HELPER_BACKEND_FAILED", win32Code: 5 }));
  assert.match(message, /\[subcode=WINDOWS_HELPER_BACKEND_FAILED\]/);
  assert.match(message, /\[win32Code=5\]/);
  assert.match(message, /Inspect the subcode\/Win32 code above/);
  assert.match(message, /antivirus or endpoint-protection policy and permissions/);
  assert.match(message, STATIC_ONLY);
});

test("prepare/commit Win32 subcodes surface win32Code and AV/permission guidance", () => {
  for (const subcode of ["JOB_CREATE_FAILED", "JOB_LIMIT_FAILED", "TARGET_ASSIGN_FAILED", "TARGET_RESUME_FAILED"]) {
    const message = thrownMessage(containmentError({ subcode, win32Code: 87 }));
    assert.match(message, new RegExp(`\\[subcode=${subcode}\\]`));
    assert.match(message, /\[win32Code=87\]/);
    assert.match(message, /antivirus or endpoint-protection policy and permissions/);
    assert.match(message, STATIC_ONLY);
  }
});

test("legacy embedded win32 codes in the subcode text are split cleanly", () => {
  const message = thrownMessage(containmentError({ subcode: "JOB_CREATE_FAILED (5)" }));
  assert.match(message, /\[subcode=JOB_CREATE_FAILED\]/);
  assert.match(message, /\[win32Code=5\]/);
  assert.doesNotMatch(message, /JOB_CREATE_FAILED \(5\)/);
  assert.match(message, /antivirus or endpoint-protection policy and permissions/);
});

test("reaper containment failures point at Settings and restart", () => {
  for (const subcode of ["REAPER_UNHEALTHY", "REAPER_REGISTER_FAILED"]) {
    const message = thrownMessage(
      new ManagedProcessError("PROCESS_CONTAINMENT_UNAVAILABLE", "Managed process crash recovery is not ready", {
        subcode,
      }),
    );
    assert.match(message, new RegExp(`\\[subcode=${subcode}\\]`));
    assert.match(message, /Settings → Managed Processes and restart Pi Desktop/);
    assert.match(message, STATIC_ONLY);
  }
});

test("unknown containment subcodes still get generic remediation", () => {
  const message = thrownMessage(containmentError({ subcode: "SOME_UNKNOWN_FAILURE" }));
  assert.match(message, /\[subcode=SOME_UNKNOWN_FAILURE\]/);
  assert.match(message, /Inspect the subcode above/);
  assert.match(message, /Settings → Managed Processes/);
  assert.match(message, /restart Pi Desktop/);
  assert.match(message, STATIC_ONLY);
  assert.match(message, NEVER_BYPASS);
});

test("containment failures without a subcode still get generic remediation", () => {
  const message = thrownMessage(containmentError(undefined));
  assert.match(message, /^PROCESS_CONTAINMENT_UNAVAILABLE: /);
  assert.doesNotMatch(message, /\[subcode=/);
  assert.match(message, /Remediation: /);
  assert.match(message, STATIC_ONLY);
});

test("non-string or blank subcodes are omitted instead of leaking into the message", () => {
  for (const subcode of [42, "   ", null]) {
    const message = thrownMessage(
      new ManagedProcessError("PROCESS_NOT_FOUND", "Managed process not found", { subcode }),
    );
    assert.equal(message, "PROCESS_NOT_FOUND: Managed process not found");
  }
});

test("subcode text is bounded and single-line", () => {
  const message = thrownMessage(containmentError({ subcode: `JOB_CREATE_FAILED\n${"x".repeat(500)}` }));
  assert.doesNotMatch(message, /\n/);
  const surfaced = /\[subcode=([^\]]*)\]/.exec(message)?.[1] ?? "";
  assert.ok(surfaced.length <= 200, `subcode must be bounded, got ${surfaced.length} chars`);
});

test("non-containment errors keep their plain message without remediation", () => {
  const message = thrownMessage(new ManagedProcessError("PROCESS_NOT_FOUND", "Managed process not found"));
  assert.equal(message, "PROCESS_NOT_FOUND: Managed process not found");
  assert.doesNotMatch(message, /Remediation|static_serve_start|\[subcode=/);
});

test("non-containment errors surface subcode but no containment remediation", () => {
  const message = thrownMessage(
    new ManagedProcessError("PROCESS_FEATURE_DISABLED", "Enable Managed Processes in Settings first", {
      subcode: "HELPER_MISSING",
    }),
  );
  assert.match(message, /\[subcode=HELPER_MISSING\]/);
  assert.doesNotMatch(message, /Remediation|static_serve_start|never bypass/);
});

test("process_start description warns about MSYS flag rewriting", () => {
  const processStart = createManagedProcessToolDefinitions(import.meta.dirname, true, {}).find(
    (tool) => tool.name === "process_start",
  );
  assert.ok(processStart);
  assert.match(processStart.description, /consumed as escapes/u, "the backslash hint stays in place");
  assert.match(processStart.description, /`cmd \/c` arrives as `C:\/`/u);
  assert.match(processStart.description, /cmd \/\/c/u);
  assert.match(processStart.description, /MSYS_NO_PATHCONV=1/u);
});

test("process_start surfaces subcode and remediation from the service error", async () => {
  const sessionManager = { getSessionId: () => "session-a" };
  setAgentSessionSource(sessionManager, "local");
  const fakeService = {
    async startForAgent() {
      throw containmentError({ subcode: "HELPER_INTEGRITY_FAILED", win32Code: 0 });
    },
  };
  const tools = createManagedProcessToolDefinitions(import.meta.dirname, true, fakeService);
  const processStart = tools.find((tool) => tool.name === "process_start");
  assert.ok(processStart);
  await assert.rejects(
    () => processStart.execute("call-1", { command: "npm run dev" }, undefined, undefined, { sessionManager }),
    (error) => {
      assert.match(error.message, /^PROCESS_CONTAINMENT_UNAVAILABLE: /);
      assert.match(error.message, /\[subcode=HELPER_INTEGRITY_FAILED\]/);
      assert.match(error.message, /\[win32Code=0\]/);
      assert.match(error.message, /Settings → Managed Processes/);
      assert.match(error.message, /rebuild\/reinstall Pi Desktop/);
      assert.match(error.message, STATIC_ONLY);
      return true;
    },
  );
});

function windowsRuntimeFixture() {
  return {
    async createExecutionContext() {
      return {
        inventoryRevision: 1,
        resolutionId: "test",
        nativeEnv: { PATH: process.env.PATH ?? "" },
        shellEnv: { PATH: process.env.PATH ?? "" },
        commands: {
          "shell.bash": {
            capability: "shell.bash",
            provider: "system",
            executable: "C:\\Program Files\\Git\\bin\\bash.exe",
            argvPrefix: [],
            binDir: "C:\\Program Files\\Git\\bin",
            cwdSemantics: "native",
            envPatch: {},
          },
        },
        summary: [],
      };
    },
    requireFromContext(_capability, context) {
      return context.commands["shell.bash"];
    },
  };
}

let ownerIdentityApplied = false;
function ensureOwnerIdentity() {
  if (ownerIdentityApplied) return;
  const original = Object.getOwnPropertyDescriptor(process, "getCreationTime");
  Object.defineProperty(process, "getCreationTime", { value: () => 1_700_000_000_123, configurable: true });
  try {
    applyManagedProcessOwnerIdentity({
      version: 1,
      mainPid: 456,
      mainStartFingerprint: "1700000000122",
      mainImagePath: process.execPath,
      hostInstanceId: randomUUID(),
    });
    ownerIdentityApplied = true;
  } finally {
    if (original) Object.defineProperty(process, "getCreationTime", original);
    else delete process.getCreationTime;
  }
}

function windowsService(backend, parentCall) {
  return new ManagedProcessService(
    { emit() {} },
    {
      platform: "win32",
      arch: "x64",
      runtime: windowsRuntimeFixture(),
      windowsBackendFactory: () => backend,
      parentCall:
        parentCall ??
        (async (method) => {
          if (method === "managedProcesses.getSettings") {
            return {
              enabled: true,
              reaperReady: true,
              capability: {
                platform: "win32",
                arch: "x64",
                supported: true,
                ready: true,
                backend: "windows-job",
              },
              windowsHelper: {
                path: "C:\\Pi\\windows-managed-process-helper.exe",
                sha256: "0".repeat(64),
                buildId: "test-build",
                provenance: "release-authoritative",
              },
            };
          }
          throw new Error(`unexpected parent call: ${method}`);
        }),
    },
  );
}

test("service preserves structured helper subcode and win32Code from prepare failures", async () => {
  ensureOwnerIdentity();
  const cwd = await mkdtemp(path.join(tmpdir(), "pi-managed-tools-helper-"));
  const backend = {
    onEvent: () => () => undefined,
    async prepare() {
      throw new WindowsHelperError("JOB_CREATE_FAILED", 5);
    },
    async dispose() {},
  };
  const service = windowsService(backend);
  const error = await service.startForAgent("session-a", cwd, true, { command: "npm run dev" }).then(
    () => assert.fail("start must reject"),
    (caught) => caught,
  );
  assert.equal(error.code, "PROCESS_CONTAINMENT_UNAVAILABLE");
  assert.deepEqual(error.details, { subcode: "JOB_CREATE_FAILED", win32Code: 5 });
  const message = thrownMessage(error);
  assert.match(message, /\[subcode=JOB_CREATE_FAILED\]/);
  assert.match(message, /\[win32Code=5\]/);
  assert.match(message, /antivirus or endpoint-protection policy and permissions/);
});

test("service splits legacy helper messages into clean subcode and win32Code", async () => {
  ensureOwnerIdentity();
  const cwd = await mkdtemp(path.join(tmpdir(), "pi-managed-tools-legacy-"));
  const backend = {
    onEvent: () => () => undefined,
    async prepare() {
      throw new Error("TARGET_CREATE_FAILED (87)");
    },
    async dispose() {},
  };
  const service = windowsService(backend);
  const error = await service.startForAgent("session-a", cwd, true, { command: "npm run dev" }).then(
    () => assert.fail("start must reject"),
    (caught) => caught,
  );
  assert.equal(error.code, "PROCESS_CONTAINMENT_UNAVAILABLE");
  assert.deepEqual(error.details, { subcode: "TARGET_CREATE_FAILED", win32Code: 87 });
});

test("service attaches a reaper subcode when crash-recovery registration fails", async () => {
  ensureOwnerIdentity();
  const cwd = await mkdtemp(path.join(tmpdir(), "pi-managed-tools-register-"));
  const backend = {
    onEvent: () => () => undefined,
    async prepare() {
      return {
        reaper: {
          version: 2,
          platform: "win32",
          processId: "proc-test",
          runId: "run-test",
          hostInstanceId: randomUUID(),
          helperPid: 1234,
          helperStartFingerprint: "1700000000123",
          jobName: "Local\\PiDesktop.Managed.test",
          helperBuildId: "test-build",
          nonce: "nonce",
          createdAt: Date.now(),
        },
        privateState: { nonce: "nonce" },
      };
    },
    async dispose() {},
  };
  const service = windowsService(backend, async (method) => {
    if (method === "managedProcesses.getSettings") {
      return {
        enabled: true,
        reaperReady: true,
        capability: { platform: "win32", arch: "x64", supported: true, ready: true, backend: "windows-job" },
        windowsHelper: {
          path: "C:\\Pi\\windows-managed-process-helper.exe",
          sha256: "0".repeat(64),
          buildId: "test-build",
          provenance: "release-authoritative",
        },
      };
    }
    if (method === "managedProcesses.register") throw new Error("journal unavailable");
    throw new Error(`unexpected parent call: ${method}`);
  });
  const error = await service.startForAgent("session-a", cwd, true, { command: "npm run dev" }).then(
    () => assert.fail("start must reject"),
    (caught) => caught,
  );
  assert.equal(error.code, "PROCESS_CONTAINMENT_UNAVAILABLE");
  assert.deepEqual(error.details, { subcode: "REAPER_REGISTER_FAILED" });
  assert.match(thrownMessage(error), /Settings → Managed Processes and restart Pi Desktop/);
});

class FakeWindowsBackend {
  #listeners = new Set();
  events = [];
  child = undefined;

  onEvent(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  emit(event) {
    this.events.push(event);
    for (const listener of [...this.#listeners]) listener(event);
  }

  async prepare() {
    return {
      reaper: {
        version: 2,
        platform: "win32",
        processId: "proc-fake",
        runId: "run-fake",
        hostInstanceId: randomUUID(),
        helperPid: 1234,
        helperStartFingerprint: "1700000000123",
        jobName: "Local\\PiDesktop.Managed.test",
        helperBuildId: "test-build",
        nonce: "nonce",
        createdAt: Date.now(),
      },
      privateState: { nonce: "nonce", hostInstanceId: randomUUID() },
    };
  }

  async commit() {
    // Announce output before the start call observes the initial window.
    this.emit({ type: "stdout", bytes: Buffer.from("READY http://127.0.0.1:5173/\n") });
    return { started: true };
  }

  write() {}

  async stop() {}

  waitForExit() {
    return new Promise(() => undefined);
  }

  async dispose() {}
}

function latchParentCall() {
  return async (method) => {
    if (method === "managedProcesses.getSettings") {
      return {
        enabled: true,
        reaperReady: true,
        capability: { platform: "win32", arch: "x64", supported: true, ready: true, backend: "windows-job" },
        windowsHelper: {
          path: "C:\\Pi\\windows-managed-process-helper.exe",
          sha256: "0".repeat(64),
          buildId: "test-build",
          provenance: "release-authoritative",
        },
      };
    }
    if (method === "managedProcesses.register") return { journalRevision: 1 };
    if (method === "managedProcesses.unregister") return { journalRevision: 2, removed: true };
    throw new Error(`unexpected parent call: ${method}`);
  };
}

async function startedWindowsService() {
  ensureOwnerIdentity();
  const cwd = await mkdtemp(path.join(tmpdir(), "pi-managed-latch-"));
  const backend = new FakeWindowsBackend();
  const service = windowsService(backend, latchParentCall());
  const started = await service.startForAgent("session-a", cwd, true, { command: "npm run dev" });
  assert.equal(started.state, "running");
  return { backend, service, cwd, started };
}

async function latchError(service, cwd) {
  return service.startForAgent("session-a", cwd, true, { command: "npm run dev" }).then(
    () => assert.fail("start must be blocked once containment failed"),
    (error) => error,
  );
}

test("host-failure records the helper stderr tail and latches with its reason", async () => {
  const { backend, service, cwd, started } = await startedWindowsService();
  backend.emit({ type: "diagnostic", source: "helper-stderr", text: "owner_lost: control-stdin-eof" });
  backend.emit({ type: "exit", exit: { code: null, reason: "host-failure" } });
  await new Promise((resolve) => setImmediate(resolve));

  const processId = started.process.processId;
  assert.equal(service.get(processId).state, "lost");
  const systemLines = service
    .read({ processId, runId: started.runId })
    .records.filter((record) => record.stream === "system")
    .map((record) => record.text);
  assert.ok(
    systemLines.some((line) => line.includes("helper stderr: owner_lost: control-stdin-eof")),
    `helper stderr must reach the record, saw: ${systemLines.join(" | ")}`,
  );
  assert.ok(
    systemLines.some((line) => /^Managed process ownership was lost \(BACKEND_EXIT_HOST_FAILURE at .+\)/.test(line)),
    `ownership loss must name its cause, saw: ${systemLines.join(" | ")}`,
  );

  const error = await latchError(service, cwd);
  assert.equal(error.code, "PROCESS_TREE_REAP_FAILED");
  assert.match(error.message, /BACKEND_EXIT_HOST_FAILURE/);
  assert.ok(error.message.includes(processId), error.message);
  assert.match(error.message, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  assert.match(error.message, /new starts are disabled — review the Processes panel and restart the app/);
  assert.equal(error.details.subcode, "BACKEND_EXIT_HOST_FAILURE");
  assert.equal(error.details.processId, processId);
  assert.equal(error.details.runId, started.runId);

  const message = thrownMessage(error);
  assert.match(message, /^PROCESS_TREE_REAP_FAILED: Managed process containment failed/);
  assert.match(message, /\[subcode=BACKEND_EXIT_HOST_FAILURE\]/);
  assert.ok(message.includes(`[processId=${processId}]`), message);
});

test("a helper stderr note arriving after the exit frame backfills the latched cause", async () => {
  const { backend, service, cwd } = await startedWindowsService();
  backend.emit({ type: "exit", exit: { code: null, reason: "host-failure" } });
  await new Promise((resolve) => setImmediate(resolve));
  backend.emit({ type: "diagnostic", source: "helper-stderr", text: "owner_lost: control-channel-disconnected" });

  const error = await latchError(service, cwd);
  assert.match(error.message, /owner_lost: control-channel-disconnected/);
});

test("backend failures latch the structured subcode for later starts", async () => {
  const { backend, service, cwd } = await startedWindowsService();
  backend.emit({
    type: "error",
    subcode: "WINDOWS_HELPER_BACKEND_FAILED",
    message: "Windows helper heartbeat timed out",
  });
  backend.emit({ type: "exit", exit: { code: null, reason: "host-failure" } });
  await new Promise((resolve) => setImmediate(resolve));

  const error = await latchError(service, cwd);
  assert.equal(error.code, "PROCESS_TREE_REAP_FAILED");
  assert.equal(error.details.subcode, "WINDOWS_HELPER_BACKEND_FAILED");
  assert.match(error.message, /Windows helper heartbeat timed out/);
  assert.match(thrownMessage(error), /\[subcode=WINDOWS_HELPER_BACKEND_FAILED\]/);
});
