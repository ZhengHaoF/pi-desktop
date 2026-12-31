import { spawn } from "node:child_process";
import path from "node:path";
import type { WindowsManagedProcessHelperDescriptor } from "../../shared/windows-managed-process-helper.ts";
import { DesktopControlError, type ComputerUseErrorCode } from "./desktop-error.ts";

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const REQUIRED_DESKTOP_CAPABILITIES = ["screenshot", "windows", "pointer", "keyboard"] as const;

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

export async function invokeWindowsDesktopHelper(
  descriptor: WindowsManagedProcessHelperDescriptor,
  request: WindowsDesktopRequest,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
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
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = JSON.parse(stdout) as Record<string, unknown>;
      } catch {
        // The structured error below carries the stable code; stderr stays diagnostic only.
      }
      if (parsed && parsed.ok !== true) {
        const subcode = typeof parsed.subcode === "string" ? parsed.subcode : undefined;
        finish(
          new DesktopControlError(
            errorCodeForSubcode(subcode),
            subcode ? `Computer Use helper failed: ${subcode}` : "Computer Use helper failed",
            { cause: stderr || undefined },
          ),
        );
        return;
      }
      if (code !== 0 || signal) {
        const legacyFrame = !signal && stdout.startsWith("PIMP");
        finish(
          new DesktopControlError(
            signal ? "ACTION_TIMEOUT" : "HELPER_PROTOCOL",
            legacyFrame
              ? `Computer Use helper does not support desktop mode (exit code ${code})`
              : `Computer Use helper exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
            { cause: stderr || undefined },
          ),
        );
        return;
      }
      if (!parsed || typeof parsed !== "object") {
        finish(new DesktopControlError("HELPER_PROTOCOL", "Computer Use helper returned malformed JSON"));
        return;
      }
      finish(undefined, parsed);
    };
    const timer = setTimeout(
      () => {
        child.kill();
        finish(new DesktopControlError("ACTION_TIMEOUT", "Computer Use helper timed out", { retryable: true }));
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
    const response = await invoke(descriptor, { action: "capability" }, options.timeoutMs ?? 2_000);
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
