#!/usr/bin/env node
/** Dev orchestration: Vite (renderer) + tsup watch (main/preload/host) + Electron. */

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cleanMainBuildOutputs } from "./build-main.mjs";
import { resolveElectronBinary, resolvePackageFile, terminateProcessTree } from "./process-utils.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rendererUrl = "http://localhost:5714";
const TSUP_WATCH_CONFIG_COUNT = 3;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "gu");
const TSUP_WATCH_READY_RE = /Watching for changes in /u;

/**
 * Wait for `tsup --watch` to finish its initial build across all sub-configs
 * before Electron reads `out/main/main.js` (otherwise Vite readiness races
 * tsup's first write and Electron crashes with Unexpected end of input).
 */
export function waitForTsupWatchReady(child, options = {}) {
  const expectedTargets = options.expectedTargets ?? TSUP_WATCH_CONFIG_COUNT;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const forwardStdout = options.stdout ?? process.stdout;
  const forwardStderr = options.stderr ?? process.stderr;

  return new Promise((resolve, reject) => {
    let settled = false;
    let readyCount = 0;
    let pendingLine = "";

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const finish = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const inspectLine = (line) => {
      if (TSUP_WATCH_READY_RE.test(line.replace(ANSI_ESCAPE_RE, ""))) {
        readyCount += 1;
        if (readyCount >= expectedTargets) finish();
      }
    };
    const onStdout = (chunk) => {
      forwardStdout.write(chunk);
      if (settled) return;
      pendingLine += chunk.toString("utf8");
      const lines = pendingLine.split(/\r?\n/u);
      pendingLine = lines.pop() ?? "";
      for (const line of lines) inspectLine(line);
    };
    const onStderr = (chunk) => {
      forwardStderr.write(chunk);
    };
    const onError = (error) => finish(new Error(`tsup watch failed to start: ${error.message}`));
    const onExit = (code, signal) =>
      finish(new Error(`tsup watch exited before ready (code=${code ?? "none"}, signal=${signal ?? "none"})`));
    const timer = setTimeout(() => {
      finish(new Error(`tsup watch did not become ready within ${timeoutMs}ms (${readyCount}/${expectedTargets})`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

export async function waitForViteReady(url, options = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((delay) => new Promise((resolve) => setTimeout(resolve, delay)));
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 100;
  const requestTimeoutMs = options.requestTimeoutMs ?? 1_000;
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  let lastFailure = "no response";

  while (now() < deadline) {
    try {
      const remaining = Math.max(1, deadline - now());
      const response = await fetchImpl(url, {
        signal: globalThis.AbortSignal.timeout(Math.min(requestTimeoutMs, remaining)),
      });
      if (response.ok) return;
      lastFailure = `HTTP ${response.status}`;
    } catch (error) {
      if (error instanceof Error) {
        const cause = error.cause;
        const code = cause?.code ?? cause?.errors?.find((e) => e?.code)?.code;
        lastFailure = code ? `${error.message} (${code})` : error.message;
      } else {
        lastFailure = String(error);
      }
    }
    options.onProgress?.(now() - startedAt, lastFailure);
    await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
  }
  throw new Error(`Vite did not become ready at ${url} within ${timeoutMs}ms (last failure: ${lastFailure})`);
}

export function createDevRuntime(projectRoot = root) {
  const children = new Set();
  let shuttingDown = false;

  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of children) terminateProcessTree(child);
    process.exit(code);
  };

  const run = (label, command, args, options = {}) => {
    const child = spawn(command, args, {
      cwd: projectRoot,
      stdio: options.stdio ?? "inherit",
      detached: process.platform !== "win32",
      env: { ...process.env, ...options.env },
    });
    children.add(child);
    child.once("error", (error) => {
      children.delete(child);
      if (!shuttingDown && options.fatal !== false) {
        console.error(`[dev] ${label} failed to start: ${error.message}`);
        shutdown(1);
      }
    });
    child.once("exit", (code, signal) => {
      children.delete(child);
      if (!shuttingDown && options.fatal !== false) {
        console.error(`[dev] ${label} exited code=${code ?? "none"} signal=${signal ?? "none"}`);
        const exitCode = code === 0 ? (options.allowCleanExit ? 0 : 1) : (code ?? 1);
        shutdown(exitCode);
      }
    });
    return child;
  };

  return { children, run, shutdown };
}

export async function runDev(projectRoot = root) {
  const runtime = createDevRuntime(projectRoot);
  process.once("SIGINT", () => runtime.shutdown(0));
  process.once("SIGTERM", () => runtime.shutdown(0));

  console.log("[dev] building main/preload/host…");
  cleanMainBuildOutputs(projectRoot);
  // The relay ships as a single bundled file the app can host as a child
  // process; build it once per dev start (it changes rarely).
  runtime.run("relay build", process.execPath, ["scripts/build-relay.mjs"], { fatal: false });
  try {
    const tsupCli = resolvePackageFile(projectRoot, "tsup", "dist/cli-default.js");
    const viteCli = resolvePackageFile(projectRoot, "vite", "bin/vite.js");
    // Scope watch to src: tsup expands its watch root with a glob that includes
    // node_modules (~2 min of 100% CPU on Windows before the first rebuild).
    // Run tsup watch once (instead of build-main + watch) and wait until all
    // sub-configs finish writing before launching Electron.
    const tsupWatch = runtime.run(
      "tsup watch",
      process.execPath,
      [tsupCli, "--config", "tsup.config.ts", "--watch", "src"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const tsupReady = waitForTsupWatchReady(tsupWatch);
    // Avoid unhandled rejection if tsup exits while Vite is still starting.
    tsupReady.catch(() => {});
    runtime.run("Vite", process.execPath, [viteCli, "--config", "vite.config.ts"]);
    await waitForViteReady(rendererUrl);

    // Wait for Vite's entry module and tsup watch's initial build in parallel
    // so Electron never loads a half-written `out/main/main.js`.
    console.log(
      "[dev] Vite server responding; waiting for the renderer entry (first start after an install can take a few minutes)…",
    );
    let lastProgressLogAt = 0;
    try {
      await waitForViteReady(`${rendererUrl}/main.tsx`, {
        timeoutMs: 300_000,
        intervalMs: 1_000,
        requestTimeoutMs: 15_000,
        onProgress: (elapsedMs, lastFailure) => {
          if (elapsedMs - lastProgressLogAt >= 15_000) {
            lastProgressLogAt = elapsedMs;
            console.log(
              `[dev] still waiting for renderer entry… (${Math.round(elapsedMs / 1_000)}s, last: ${lastFailure})`,
            );
          }
        },
      });
    } catch (error) {
      console.error(
        `[dev] renderer entry not ready in time; starting Electron anyway (the in-window splash covers the wait): ${error instanceof Error ? error.message : error}`,
      );
    }

    await tsupReady;
    console.log("[dev] Vite and main/preload/host ready; starting Electron…");
    runtime.run("Electron", resolveElectronBinary(projectRoot), ["."], {
      allowCleanExit: true,
      env: {
        VITE_DEV_SERVER_URL: rendererUrl,
        ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
        // Electron-based parent terminals may export this; never pass it to Electron itself.
        ELECTRON_RUN_AS_NODE: undefined,
      },
    });
  } catch (error) {
    console.error(`[dev] ${error instanceof Error ? error.message : error}`);
    runtime.shutdown(1);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) void runDev();
