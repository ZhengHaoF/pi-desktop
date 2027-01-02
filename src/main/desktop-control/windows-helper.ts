import { spawn } from "node:child_process";
import path from "node:path";
import type { WindowsManagedProcessHelperDescriptor } from "../../shared/windows-managed-process-helper.ts";
import { DesktopControlError, type ComputerUseErrorCode } from "./desktop-error.ts";

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_DIAGNOSTIC_CHARS = 400;
const REQUIRED_DESKTOP_CAPABILITIES = ["screenshot", "windows", "pointer", "keyboard"] as const;

export type WindowsHelperInvokeOptions = { timeoutMs?: number; logPath?: string };

export type WindowsDesktopHelperProbeResult =
  { ok: true } | { ok: false; errorCode: "HELPER_INTEGRITY" | "HELPER_PROTOCOL"; reason: string };

export type WindowsDesktopRequest =
  | { action: "capability" }
  | { action: "input_status" }
  | { action: "list_windows" }
  | { action: "focus_window"; handle: number }
  | { action: "screenshot"; maxWidth?: number; maxHeight?: number }
  | { action: "pointer"; pointer: Record<string, unknown> }
  | { action: "input"; input: Record<string, unknown> };

function errorCodeForSubcode(subcode: string | undefined): ComputerUseErrorCode {
  switch (subcode) {
    case "HELPER_INVALID_FRAME":
      return "INVALID_REQUEST";
    case "HELPER_PROTOCOL_MISMATCH":
      return "HELPER_PROTOCOL";
    case "DESKTOP_CAPTURE_FAILED":
    case "DESKTOP_ACTION_FAILED":
    case "DESKTOP_WINDOW_NOT_FOUND":
    case "DESKTOP_RESULT_TOO_LARGE":
    case "DESKTOP_INPUT_TOO_LARGE":
      return "ACTION_FAILED";
    default:
      return "HELPER_PROTOCOL";
  }
}

export type HelperFailureReason = "exit" | "signal" | "timeout" | "malformed" | "rejected" | "unsupported-desktop-mode";

export interface HelperFailureDetails {
  reason: HelperFailureReason;
  buildId: string;
  code?: number | null;
  signal?: NodeJS.Signals | null;
  subcode?: string;
  win32Code?: number;
  stdout?: string;
  stderr?: string;
  logPath?: string;
}

/** Bounded, single-line stream tail: control bytes from binary frames never reach the transcript raw. */
function diagnosticTail(value: string | undefined): string {
  const cleaned = (value ?? "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return "(empty)";
  return cleaned.length > MAX_DIAGNOSTIC_CHARS ? `…${cleaned.slice(-MAX_DIAGNOSTIC_CHARS)}` : cleaned;
}

function helperLogPath(details: HelperFailureDetails): string {
  return details.logPath ? `"${details.logPath}"` : "Settings → About → Open logs";
}

function win32CodeText(code: number): string {
  return `${(code >>> 0).toString(16).toUpperCase().padStart(8, "0")} (${code})`;
}

/**
 * Agent-facing failure text. A reader must be able to tell a stale helper from a refused request
 * and know where to look next, without re-running the smoke test or opening a debugger.
 */
export function formatHelperFailure(details: HelperFailureDetails): string {
  const build = details.buildId ? ` (helper build ${details.buildId})` : "";
  const status = details.signal
    ? `was stopped by signal ${details.signal}`
    : `exited with code ${details.code ?? "unknown"}`;
  const head =
    details.reason === "timeout"
      ? `Computer Use helper timed out${build}.`
      : details.reason === "malformed"
        ? `Computer Use helper returned malformed JSON${build}.`
        : details.reason === "rejected"
          ? `Computer Use helper rejected the request: ${details.subcode ?? "unknown subcode"}${
              details.win32Code === undefined ? "" : `, win32Code ${win32CodeText(details.win32Code)}`
            }${build}.`
          : details.reason === "unsupported-desktop-mode"
            ? `Computer Use helper does not support desktop mode (${status}${build}).`
            : `Computer Use helper ${status}${build}.`;
  const next =
    details.reason === "rejected"
      ? `See the "windows desktop helper" and "computer-use" lines in ${helperLogPath(details)}.`
      : details.reason === "timeout"
        ? `Retry the call; if it repeats, read the "windows desktop helper" lines in ${helperLogPath(details)}.`
        : `Rebuild it with \`npm run build:windows-helper\` and restart Pi Desktop, then read the "windows desktop helper" lines in ${helperLogPath(details)}.`;
  return [
    head,
    `helper stderr: ${diagnosticTail(details.stderr)}`,
    `helper stdout: ${diagnosticTail(details.stdout)}`,
    next,
  ].join("\n");
}

export async function invokeWindowsDesktopHelper(
  descriptor: WindowsManagedProcessHelperDescriptor,
  request: WindowsDesktopRequest,
  options: WindowsHelperInvokeOptions = {},
): Promise<Record<string, unknown>> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const shared = { buildId: descriptor.buildId, ...(options.logPath ? { logPath: options.logPath } : {}) };
  if (!path.isAbsolute(descriptor.path) || path.basename(descriptor.path) !== "pi-managed-process-helper.exe") {
    throw new DesktopControlError("HELPER_INTEGRITY", "Windows helper path is invalid");
  }
  const payload = JSON.stringify(request);
  if (Buffer.byteLength(payload, "utf8") > 128 * 1024) {
    throw new DesktopControlError("INVALID_REQUEST", "Computer Use request is too large");
  }

  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = spawn(descriptor.path, ["--desktop-json-v1"], {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("close", onClose);
      if (error) reject(error);
      else resolve(value!);
    };
    const onStdout = (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout, "utf8") > MAX_RESPONSE_BYTES) {
        child.kill();
        finish(new DesktopControlError("ACTION_FAILED", "Computer Use helper response exceeded the limit"));
      }
    };
    const onStderr = (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4_096);
    };
    const onError = (error: Error) => finish(error);
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      const outcome = resolveHelperClose({ ...shared, code, signal, stdout, stderr });
      finish(outcome.ok ? undefined : outcome.error, outcome.ok ? outcome.response : undefined);
    };
    const timer = setTimeout(
      () => {
        child.kill();
        finish(
          new DesktopControlError(
            "ACTION_TIMEOUT",
            formatHelperFailure({ ...shared, reason: "timeout", stdout, stderr }),
            {
              retryable: true,
            },
          ),
        );
      },
      Math.max(1_000, timeoutMs),
    );
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.on("error", onError);
    child.on("close", onClose);
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(payload, "utf8");
  });
}

export type WindowsHelperCloseOutcome =
  { ok: true; response: Record<string, unknown> } | { ok: false; error: DesktopControlError };

/**
 * Turns a finished helper process into a response or a diagnostic error. Kept pure so tests can
 * replay the exact bytes a stale helper writes (legacy `PIMP` frames) without a Windows build.
 */
export function resolveHelperClose(input: {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  buildId: string;
  logPath?: string;
}): WindowsHelperCloseOutcome {
  const shared = {
    buildId: input.buildId,
    stdout: input.stdout,
    stderr: input.stderr,
    ...(input.logPath ? { logPath: input.logPath } : {}),
  };
  const cause = input.stderr || undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.stdout);
  } catch {
    // The branches below describe what the process actually wrote instead of guessing.
  }
  const record =
    parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  if (record && record.ok !== true) {
    const subcode = typeof record.subcode === "string" ? record.subcode : undefined;
    const win32Code =
      typeof record.win32Code === "number" && Number.isSafeInteger(record.win32Code) ? record.win32Code : undefined;
    return {
      ok: false,
      error: new DesktopControlError(
        errorCodeForSubcode(subcode),
        formatHelperFailure({
          ...shared,
          reason: "rejected",
          ...(subcode ? { subcode } : {}),
          ...(win32Code === undefined ? {} : { win32Code }),
        }),
        { cause },
      ),
    };
  }
  if (input.code !== 0 || input.signal) {
    // A helper build without desktop mode answers with the managed-process frame stream and
    // exit code 2, which is worth naming separately from an unknown non-zero exit.
    const legacyFrame = !input.signal && input.stdout.startsWith("PIMP");
    return {
      ok: false,
      error: new DesktopControlError(
        input.signal ? "ACTION_TIMEOUT" : "HELPER_PROTOCOL",
        formatHelperFailure({
          ...shared,
          reason: input.signal ? "signal" : legacyFrame ? "unsupported-desktop-mode" : "exit",
          code: input.code,
          signal: input.signal,
        }),
        { cause },
      ),
    };
  }
  if (!record) {
    return {
      ok: false,
      error: new DesktopControlError("HELPER_PROTOCOL", formatHelperFailure({ ...shared, reason: "malformed" }), {
        cause,
      }),
    };
  }
  return { ok: true, response: record };
}

export function isValidDesktopCapabilityResponse(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.ok !== true || record.platform !== "windows" || record.arch !== "x64") return false;
  const capabilities = record.capabilities;
  if (!Array.isArray(capabilities)) return false;
  return REQUIRED_DESKTOP_CAPABILITIES.every((capability) => capabilities.includes(capability));
}

export async function probeWindowsDesktopHelper(
  descriptor: WindowsManagedProcessHelperDescriptor,
  options: {
    timeoutMs?: number;
    invoke?: typeof invokeWindowsDesktopHelper;
  } = {},
): Promise<WindowsDesktopHelperProbeResult> {
  const invoke = options.invoke ?? invokeWindowsDesktopHelper;
  try {
    const response = await invoke(descriptor, { action: "capability" }, { timeoutMs: options.timeoutMs ?? 2_000 });
    if (!isValidDesktopCapabilityResponse(response)) {
      return { ok: false, errorCode: "HELPER_PROTOCOL", reason: "HELPER_DESKTOP_CAPABILITY_INVALID" };
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof DesktopControlError) {
      return {
        ok: false,
        errorCode: error.code === "HELPER_INTEGRITY" ? "HELPER_INTEGRITY" : "HELPER_PROTOCOL",
        reason: error.message,
      };
    }
    return {
      ok: false,
      errorCode: "HELPER_PROTOCOL",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
