import assert from "node:assert/strict";
import test from "node:test";
import { DesktopControlError } from "./desktop-error.ts";
import {
  formatHelperFailure,
  isValidDesktopCapabilityResponse,
  probeWindowsDesktopHelper,
  resolveHelperClose,
} from "./windows-helper.ts";

// A helper build without desktop mode replies with the managed-process frame stream and exits 2.
// This is the exact prefix the pre-Computer-Use helper wrote in the field report.
const LEGACY_FRAME_STDOUT =
  'PIMP\u0001\u0000\u0000\u0001\u00aa\u0000\u0000\u0000\u0001\u0000\u0000\u0000{"protocolVersion":1,"buildId":"pimpd-0.10.0-p1-601ebe1a598e"}';

const DESCRIPTOR = {
  path: "C:\\Program Files\\Pi Desktop\\resources\\managed-process\\win32-x64\\pi-managed-process-helper.exe",
  protocolVersion: 1,
  buildId: "pimpd-0.10.0-p1-abcdef012345",
  arch: "x64",
  provenance: "windows-native-dev",
  sha256: "0".repeat(64),
};

test("isValidDesktopCapabilityResponse requires all desktop capabilities on Windows x64", () => {
  assert.equal(
    isValidDesktopCapabilityResponse({
      ok: true,
      platform: "windows",
      arch: "x64",
      capabilities: ["screenshot", "windows", "pointer", "keyboard"],
    }),
    true,
  );
  assert.equal(
    isValidDesktopCapabilityResponse({
      ok: true,
      platform: "windows",
      arch: "x64",
      capabilities: ["screenshot", "windows"],
    }),
    false,
  );
  assert.equal(
    isValidDesktopCapabilityResponse({
      ok: true,
      platform: "darwin",
      arch: "x64",
      capabilities: ["screenshot", "windows", "pointer", "keyboard"],
    }),
    false,
  );
  assert.equal(isValidDesktopCapabilityResponse(null), false);
});

test("probeWindowsDesktopHelper maps valid, malformed, and protocol-mismatch helper results", async () => {
  const ok = await probeWindowsDesktopHelper(DESCRIPTOR, {
    invoke: async () => ({
      ok: true,
      platform: "windows",
      arch: "x64",
      capabilities: ["screenshot", "windows", "pointer", "keyboard"],
    }),
  });
  assert.deepEqual(ok, { ok: true });

  const missingCap = await probeWindowsDesktopHelper(DESCRIPTOR, {
    invoke: async () => ({ ok: true, platform: "windows", arch: "x64", capabilities: ["windows"] }),
  });
  assert.equal(missingCap.ok, false);
  assert.equal(missingCap.errorCode, "HELPER_PROTOCOL");

  const mismatch = await probeWindowsDesktopHelper(DESCRIPTOR, {
    invoke: async () => {
      throw new DesktopControlError(
        "HELPER_PROTOCOL",
        "Computer Use helper does not support desktop mode (exit code 2)",
      );
    },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.errorCode, "HELPER_PROTOCOL");
  assert.match(mismatch.reason, /does not support desktop mode/);

  const integrity = await probeWindowsDesktopHelper(DESCRIPTOR, {
    invoke: async () => {
      throw new DesktopControlError("HELPER_INTEGRITY", "Windows helper path is invalid");
    },
  });
  assert.equal(integrity.ok, false);
  assert.equal(integrity.errorCode, "HELPER_INTEGRITY");
});

test("a non-zero exit names the code, the streams, the build, and where to look next", () => {
  const outcome = resolveHelperClose({
    code: 2,
    signal: null,
    stdout: "",
    stderr: "\u0000\u0000theme load failed\n",
    buildId: DESCRIPTOR.buildId,
    logPath: "C:\\Users\\me\\AppData\\Roaming\\Pi Agent Desktop\\logs\\main.log",
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, "HELPER_PROTOCOL");
  const message = outcome.error.message;
  assert.match(message, /exited with code 2/);
  assert.match(message, /helper build pimpd-0\.10\.0-p1-abcdef012345/);
  assert.match(message, /helper stderr: theme load failed/);
  assert.match(message, /helper stdout: \(empty\)/);
  assert.match(message, /npm run build:windows-helper/);
  assert.match(message, /logs\\main\.log/);
  assert.doesNotMatch(message, /exited with code 2$/);
});

test("a legacy helper build is named as unsupported instead of a bare exit code", () => {
  const outcome = resolveHelperClose({
    code: 2,
    signal: null,
    stdout: LEGACY_FRAME_STDOUT,
    stderr: "",
    buildId: "pimpd-0.10.0-p1-601ebe1a598e",
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, "HELPER_PROTOCOL");
  assert.match(outcome.error.message, /does not support desktop mode \(exited with code 2/);
  assert.match(outcome.error.message, /helper build pimpd-0\.10\.0-p1-601ebe1a598e/);
  assert.match(outcome.error.message, /helper stdout: .*PIMP/);
  assert.match(outcome.error.message, /Settings → About → Open logs/);
});

test("a structured helper rejection keeps the subcode and the win32 code", () => {
  const outcome = resolveHelperClose({
    code: 2,
    signal: null,
    stdout: JSON.stringify({ ok: false, subcode: "DESKTOP_CAPTURE_FAILED", win32Code: 5 }),
    stderr: "capture denied",
    buildId: DESCRIPTOR.buildId,
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, "ACTION_FAILED");
  assert.match(outcome.error.message, /rejected the request: DESKTOP_CAPTURE_FAILED/);
  assert.match(outcome.error.message, /win32Code 00000005 \(5\)/);
  assert.match(outcome.error.message, /helper stderr: capture denied/);
});

test("malformed, timed-out, and signalled helpers stay distinguishable", () => {
  const malformed = resolveHelperClose({
    code: 0,
    signal: null,
    stdout: "not json",
    stderr: "",
    buildId: DESCRIPTOR.buildId,
  });
  assert.equal(malformed.ok, false);
  assert.match(malformed.error.message, /malformed JSON/);
  assert.match(malformed.error.message, /helper stdout: not json/);

  const signalled = resolveHelperClose({
    code: null,
    signal: "SIGTERM",
    stdout: "",
    stderr: "",
    buildId: DESCRIPTOR.buildId,
  });
  assert.equal(signalled.ok, false);
  assert.equal(signalled.error.code, "ACTION_TIMEOUT");
  assert.match(signalled.error.message, /stopped by signal SIGTERM/);

  const timeout = formatHelperFailure({ reason: "timeout", buildId: DESCRIPTOR.buildId, stdout: "", stderr: "" });
  assert.match(timeout, /timed out/);
  assert.match(timeout, /helper stdout: \(empty\)/);
});

test("diagnostic tails are bounded and keep the end of the stream", () => {
  const message = formatHelperFailure({
    reason: "exit",
    buildId: DESCRIPTOR.buildId,
    code: 3,
    stdout: "x".repeat(5_000) + "TAIL",
    stderr: "y".repeat(5_000),
  });
  const lines = message.split("\n");
  assert.equal(lines[1].includes("\u0000"), false);
  assert.ok(lines[1].length < 460, `stderr line stays bounded: ${lines[1].length}`);
  assert.match(lines[2], /TAIL$/);
  assert.ok(lines[2].length < 460, `stdout line stays bounded: ${lines[2].length}`);
});

test("a stale helper build can never pass the readiness probe", async () => {
  const probe = await probeWindowsDesktopHelper(DESCRIPTOR, {
    invoke: async (_descriptor, _request, options) => {
      const outcome = resolveHelperClose({
        code: 2,
        signal: null,
        stdout: LEGACY_FRAME_STDOUT,
        stderr: "",
        buildId: DESCRIPTOR.buildId,
        logPath: options?.logPath,
      });
      if (!outcome.ok) throw outcome.error;
      return outcome.response;
    },
  });
  assert.equal(probe.ok, false);
  assert.equal(probe.errorCode, "HELPER_PROTOCOL");
  assert.match(probe.reason, /does not support desktop mode/);
});

test("a successful frame still resolves to its JSON payload", () => {
  const outcome = resolveHelperClose({
    code: 0,
    signal: null,
    stdout: '{"ok":true,"windows":[]}',
    stderr: "",
    buildId: DESCRIPTOR.buildId,
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.response, { ok: true, windows: [] });
});
