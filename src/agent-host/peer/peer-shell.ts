/**
 * Remote shell executor for the peer plane.
 *
 * A peer shell is the widest surface this feature opens, so the runner is
 * deliberately small and bounded:
 * - output is capped per stream (the caller sees the head plus a marker),
 * - every run has a hard deadline that kills the whole process tree,
 * - `abort` (a separate peer request) kills a tree by request id, which is how
 *   "stop" on the session host reaches the machine that is actually running.
 *
 * It is not a toolchain resolver: the peer runs whatever shell binary the
 * platform provides (`bash` on POSIX, `powershell.exe`/`pwsh` for PowerShell).
 * A missing binary is reported as PEER_SHELL_UNAVAILABLE by the service.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { PEER_MAX_SHELL_OUTPUT_BYTES, PEER_SHELL_TIMEOUT_MS } from "./policy.ts";

export interface PeerShellInput {
  /** "bash" or "powershell"; anything else is rejected before reaching here. */
  shell: "bash" | "powershell";
  command: string;
  /** Absolute, already root-verified working directory. */
  cwd: string;
  /** Tool call id; `peer.shell.abort` addresses a run by this key. */
  requestId?: string;
  timeoutMs?: number;
}

export interface PeerShellResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  durationMs: number;
  /** True when the shell binary itself could not be started. */
  unavailable?: boolean;
}

export interface PeerShellRunner {
  run(input: PeerShellInput): Promise<PeerShellResult>;
  /** Kill the tree of one running request; false when nothing was running. */
  abort(requestId: string): boolean;
  /** Kill everything (gateway stop, unpair). */
  abortAll(): void;
  runningCount(): number;
}

export interface PeerResolvedShell {
  file: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
}

export type PeerShellResolver = (
  shell: "bash" | "powershell",
  command: string,
  cwd: string,
) => Promise<PeerResolvedShell | undefined> | PeerResolvedShell | undefined;

export interface PeerShellRunnerOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  maxOutputBytes?: number;
  defaultTimeoutMs?: number;
  /** Resolve host-managed shell binaries/env (e.g. Git Bash outside PATH). */
  resolveShell?: PeerShellResolver;
  /** Injected for tests; defaults to child_process.spawn. */
  spawnProcess?: typeof spawn;
}

interface Running {
  child: ChildProcess;
  timedOut: boolean;
  aborted: boolean;
  finish: (result: PeerShellResult) => void;
}

function windowsBashExecutable(env: NodeJS.ProcessEnv): string {
  const pf = env.ProgramFiles ?? env.PROGRAMFILES;
  const pf86 = env["ProgramFiles(x86)"];
  const localAppData = env.LocalAppData ?? env.LOCALAPPDATA;
  const candidates = [
    pf ? path.win32.join(pf, "Git", "bin", "bash.exe") : "",
    pf86 ? path.win32.join(pf86, "Git", "bin", "bash.exe") : "",
    localAppData ? path.win32.join(localAppData, "Programs", "Git", "bin", "bash.exe") : "",
    pf ? path.win32.join(pf, "Git", "usr", "bin", "bash.exe") : "",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      /* ignore inaccessible candidates */
    }
  }
  return "bash.exe";
}

function windowsPowerShellExecutable(env: NodeJS.ProcessEnv): string {
  const sysRoot = env.SystemRoot ?? env.SYSTEMROOT;
  if (sysRoot) {
    const systemPs = path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    try {
      if (existsSync(systemPs)) return systemPs;
    } catch {
      /* ignore inaccessible candidates */
    }
  }
  return "powershell.exe";
}

function defaultInvocation(
  shell: "bash" | "powershell",
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  allowHostProbe: boolean,
): { file: string; args: string[] } {
  if (shell === "powershell") {
    return platform === "win32"
      ? {
          file: allowHostProbe ? windowsPowerShellExecutable(env) : "powershell.exe",
          args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
        }
      : { file: "pwsh", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command] };
  }
  return platform === "win32"
    ? { file: allowHostProbe ? windowsBashExecutable(env) : "bash.exe", args: ["-lc", command] }
    : { file: "bash", args: ["-lc", command] };
}

/** Kill the whole tree: Windows needs taskkill /T, POSIX a process group. */
function killTree(child: ChildProcess, platform: NodeJS.Platform, spawnProcess: typeof spawn): void {
  const pid = child.pid;
  if (!pid) return;
  if (platform === "win32") {
    try {
      const killer = spawnProcess("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => child.kill());
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  const escalation = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }, 3_000);
  if (typeof escalation.unref === "function") escalation.unref();
}

export function createPeerShellRunner(options: PeerShellRunnerOptions = {}): PeerShellRunner {
  const platform = options.platform ?? process.platform;
  const maxOutputBytes = options.maxOutputBytes ?? PEER_MAX_SHELL_OUTPUT_BYTES;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? PEER_SHELL_TIMEOUT_MS;
  const spawnProcess = options.spawnProcess ?? spawn;
  const allowHostProbe = !options.spawnProcess && platform === process.platform;
  const env = options.env ?? process.env;
  const running = new Map<string, Running>();

  async function run(input: PeerShellInput): Promise<PeerShellResult> {
    const startedAt = Date.now();
    let custom: PeerResolvedShell | undefined;
    try {
      custom = await options.resolveShell?.(input.shell, input.command, input.cwd);
    } catch {
      custom = undefined;
    }
    const fallback = defaultInvocation(input.shell, input.command, platform, env, allowHostProbe);
    const file = custom?.file || fallback.file;
    const args = custom?.args ?? fallback.args;
    const spawnEnv = custom?.env ?? env;
    const timeoutMs = Math.min(Math.max(1_000, input.timeoutMs ?? defaultTimeoutMs), Math.max(defaultTimeoutMs, 1_000));
    return new Promise((resolve) => {
      let settled = false;
      let stdout = "";
      let stderr = "";
      let truncated = false;
      const append = (current: string, chunk: string): string => {
        const room = maxOutputBytes - current.length;
        if (room <= 0) {
          truncated = true;
          return current;
        }
        if (chunk.length > room) {
          truncated = true;
          return current + chunk.slice(0, room);
        }
        return current + chunk;
      };

      let child: ChildProcess;
      try {
        child = spawnProcess(file, args, {
          cwd: input.cwd,
          env: spawnEnv,
          windowsHide: true,
          // POSIX: own process group so abort can reach grandchildren.
          ...(platform === "win32" ? {} : { detached: true }),
        });
      } catch (error) {
        resolve({
          exitCode: null,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
          timedOut: false,
          aborted: false,
          truncated: false,
          durationMs: Date.now() - startedAt,
          unavailable: true,
        });
        return;
      }

      const entry: Running = {
        child,
        timedOut: false,
        aborted: false,
        finish: (result) => {
          if (settled) return;
          settled = true;
          if (input.requestId) running.delete(input.requestId);
          resolve(result);
        },
      };
      if (input.requestId) running.set(input.requestId, entry);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = append(stdout, chunk.toString("utf8"));
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = append(stderr, chunk.toString("utf8"));
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        entry.finish({
          exitCode: null,
          stdout,
          stderr: `${stderr}${stderr ? "\n" : ""}${error.message}`,
          timedOut: false,
          aborted: false,
          truncated,
          durationMs: Date.now() - startedAt,
          ...(error.code === "ENOENT" ? { unavailable: true } : {}),
        });
      });
      const timer = setTimeout(() => {
        entry.timedOut = true;
        killTree(child, platform, spawnProcess);
        // Do not hang forever on a tree that ignores the kill.
        setTimeout(() => {
          entry.finish({
            exitCode: null,
            stdout,
            stderr,
            timedOut: true,
            aborted: entry.aborted,
            truncated,
            durationMs: Date.now() - startedAt,
          });
        }, 2_000);
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      child.once("close", (code) => {
        clearTimeout(timer);
        entry.finish({
          exitCode: typeof code === "number" ? code : null,
          stdout,
          stderr,
          timedOut: entry.timedOut,
          aborted: entry.aborted,
          truncated,
          durationMs: Date.now() - startedAt,
        });
      });
    });
  }

  return {
    run,
    abort(requestId) {
      const entry = running.get(requestId);
      if (!entry) return false;
      entry.aborted = true;
      killTree(entry.child, platform, spawnProcess);
      return true;
    },
    abortAll() {
      for (const entry of running.values()) {
        entry.aborted = true;
        killTree(entry.child, platform, spawnProcess);
      }
    },
    runningCount() {
      return running.size;
    },
  };
}
