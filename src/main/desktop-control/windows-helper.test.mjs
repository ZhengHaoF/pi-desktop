import assert from "node:assert/strict";
import test from "node:test";
import { DesktopControlError } from "./desktop-error.ts";
import { isValidDesktopCapabilityResponse, probeWindowsDesktopHelper } from "./windows-helper.ts";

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
