import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { importTestBundle } from "#test-bundle";
import { createToolchainBashOptions } from "./toolchain-bash.ts";

const { createDesktopSessionTools, ToolchainRuntime } = await importTestBundle("desktop-bash-refresh", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: `
    export { createDesktopSessionTools } from "./desktop-session-tools.ts";
    export { ToolchainRuntime } from "./toolchain-runtime.ts";`,
  },
});

function context(commands) {
  return {
    inventoryRevision: 21,
    resolutionId: "resolution-21",
    cwd: "/workspace",
    intent: "agent-shell",
    commands,
    nativeEnv: { PATH: "/native" },
    shellEnv: { PATH: "/resolved/bin:/usr/bin", PI_DESKTOP_TOOLCHAIN_REVISION: "21" },
    summary: [],
  };
}

test("pins Agent Bash to the resolved executable and context-local environment", () => {
  // A desktop-launched test runner already carries this variable.
  const inheritedRevision = process.env.PI_DESKTOP_TOOLCHAIN_REVISION;
  const descriptor = {
    capability: "shell.bash",
    provider: "system",
    executable: "/resolved/bin/bash",
    argvPrefix: [],
    binDir: "/resolved/bin",
    version: "5.2.0",
    cwdSemantics: "posix",
    envPatch: {},
  };
  const options = createToolchainBashOptions(context({ "shell.bash": descriptor }), undefined, "source profile");
  assert.equal(options.shellPath, "/resolved/bin/bash");
  assert.equal(options.commandPrefix, "source profile");
  const spawned = options.spawnHook({ command: "/resolved/bin/bash", args: [], env: { KEEP: "yes" } });
  assert.deepEqual(spawned.env, {
    KEEP: "yes",
    PATH: "/resolved/bin:/usr/bin",
    PI_DESKTOP_TOOLCHAIN_REVISION: "21",
  });
  assert.equal(process.env.PI_DESKTOP_TOOLCHAIN_REVISION, inheritedRevision);
});

test("removes host credentials from Agent Bash environment", () => {
  const descriptor = {
    capability: "shell.bash",
    provider: "system",
    executable: "/resolved/bin/bash",
    argvPrefix: [],
    binDir: "/resolved/bin",
    version: "5.2.0",
    cwdSemantics: "posix",
    envPatch: {},
  };
  const toolContext = context({ "shell.bash": descriptor });
  toolContext.shellEnv.XAI_API_KEY = "provider-secret";
  toolContext.shellEnv.CLI_PROXY_API_KEY = "proxy-secret";
  const options = createToolchainBashOptions(toolContext);
  const spawned = options.spawnHook({
    command: "/resolved/bin/bash",
    args: [],
    env: { GITHUB_TOKEN: "github-secret", SAFE_VALUE: "kept" },
  });
  assert.equal(spawned.env.XAI_API_KEY, undefined);
  assert.equal(spawned.env.CLI_PROXY_API_KEY, undefined);
  assert.equal(spawned.env.GITHUB_TOKEN, undefined);
  assert.equal(spawned.env.SAFE_VALUE, "kept");
});

test("reports structured Bash absence and never falls back to PATH", async () => {
  const missing = Object.assign(new Error("Bash required"), {
    code: "TOOLCHAIN_BASH_REQUIRED",
    capability: "shell.bash",
  });
  const runtime = {
    requireFromContext(capability) {
      assert.equal(capability, "shell.bash");
      throw missing;
    },
  };
  const options = createToolchainBashOptions(context({}), runtime);
  await assert.rejects(options.operations.exec("echo test", { cwd: "/workspace" }), missing);
});

test(
  "aborting Desktop Bash does not run the next command in the list",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "pi-150-bash-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const options = createToolchainBashOptions(context({ "shell.bash": { executable: "/bin/bash" } }));
    const controller = new globalThis.AbortController();
    let output = "";
    await assert.rejects(
      options.operations.exec("printf 'ready\\n'; /bin/sleep 30; printf 'must-not-run\\n'", root, {
        signal: controller.signal,
        timeout: 5,
        onData: (chunk) => {
          output += chunk.toString();
          if (output.includes("ready")) controller.abort();
        },
      }),
      /abort/i,
    );
    assert.match(output, /ready/);
    assert.doesNotMatch(output, /must-not-run/);
  },
);

test("decodes GBK Windows diagnostics from Git Bash into UTF-8", { skip: process.platform !== "win32" }, async (t) => {
  const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
  const bash = [
    path.join(programFiles, "Git", "bin", "bash.exe"),
    path.join(programFiles, "Git", "usr", "bin", "bash.exe"),
  ].find((candidate) => existsSync(candidate));
  if (!bash) return t.skip("Git Bash is not installed");
  const options = createToolchainBashOptions(
    context({ "shell.bash": { capability: "shell.bash", provider: "system", executable: bash } }),
  );
  let output = "";
  const { exitCode } = await options.operations.exec(
    String.raw`printf 'warning C4018: \326\320\316\304\n'`,
    process.cwd(),
    {
      onData: (chunk) => {
        output += chunk.toString("utf8");
      },
    },
  );
  assert.equal(exitCode, 0);
  assert.equal(output, "warning C4018: 中文\n");
});

test("active session bash recovers automatically when ToolchainRuntime updates from missing shell.bash to available", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-session-bash-refresh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const emptySnapshot = {
    revision: 1,
    generatedAt: "2026-12-16T03:40:02.000Z",
    platform: process.platform,
    arch: process.arch,
    candidates: [],
    defaults: {},
    publicState: { coreReady: true, capabilities: {} },
  };
  const readySnapshot = {
    ...emptySnapshot,
    revision: 2,
    defaults: {
      "shell.bash": {
        capability: "shell.bash",
        provider: "system",
        executable: process.execPath,
        argvPrefix: [],
        binDir: path.dirname(process.execPath),
        version: "5.2.0",
        cwdSemantics: "posix",
        envPatch: {},
      },
    },
  };

  let currentSnapshot = emptySnapshot;
  let releaseResolve;
  const resolveGate = new Promise((resolve) => {
    releaseResolve = resolve;
  });
  const runtime = new ToolchainRuntime({
    fetchSnapshot: async () => currentSnapshot,
    resolveProject: async (cwd, intent) => {
      if (currentSnapshot.revision === 2) await resolveGate;
      return {
        id: `r-${currentSnapshot.revision}`,
        inventoryRevision: currentSnapshot.revision,
        workspaceKey: "ws",
        requirementsHash: "req",
        cwd,
        intent,
        commands: currentSnapshot.defaults,
        summary: [],
      };
    },
  });
  runtime.apply(emptySnapshot);

  const tools = await createDesktopSessionTools(
    root,
    { getSessionId: () => "session-refresh" },
    { isProjectTrusted: () => false, getShellCommandPrefix: () => undefined },
    { tool: () => ({ name: "history", execute: async () => ({ content: [] }) }) },
    { runtime, platform: process.platform },
  );

  const destroyCallbacks = [];
  let publishedSummary;
  const wrapper = {
    setToolchainSummary(revision, summary) {
      publishedSummary = { revision, summary };
    },
    onDestroy(cb) {
      destroyCallbacks.push(cb);
      return () => {};
    },
  };
  let availabilityCheck;
  tools.attach(wrapper, {
    setAvailability(fn) {
      availabilityCheck = fn;
    },
    isAllowed: () => true,
  });
  assert.equal(availabilityCheck("bash"), false);
  assert.equal(publishedSummary.revision, 1);

  currentSnapshot = readySnapshot;
  runtime.apply(readySnapshot);

  // Calling bash while the revision-triggered refresh is still resolving must wait for the new context.
  const bashTool = tools.customTools.find((tool) => tool.name === "bash");
  const execPromise = bashTool.execute("call-1", { command: "-e \"console.log('ok')\"" });
  releaseResolve();
  // Regardless of bash syntax with node as mock shell, it must NOT fail with TOOLCHAIN_BASH_REQUIRED.
  const result = await execPromise.catch((error) => error);
  assert.notEqual(result?.code, "TOOLCHAIN_BASH_REQUIRED");
  assert.equal(availabilityCheck("bash"), true);
  assert.equal(publishedSummary.revision, 2);
  assert.equal(destroyCallbacks.length, 1);
});
