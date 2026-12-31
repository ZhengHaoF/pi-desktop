import assert from "node:assert/strict";
import test from "node:test";
import { DesktopPolicyEngine } from "./desktop-policy.ts";
import {
  DEFAULT_COMPUTER_USE_SETTINGS,
  normalizeComputerUseSettings,
  validateComputerUseSettings,
} from "../../shared/computer-use.ts";

test("Computer Use settings are default-off and tolerate persisted values", () => {
  assert.deepEqual(normalizeComputerUseSettings(undefined), DEFAULT_COMPUTER_USE_SETTINGS);
  assert.deepEqual(normalizeComputerUseSettings({ enabled: true, mode: "auto" }), {
    version: 1,
    enabled: true,
    mode: "auto",
  });
  assert.deepEqual(validateComputerUseSettings({ version: 1, enabled: false, mode: "ask" }), {
    version: 1,
    enabled: false,
    mode: "ask",
  });
  assert.throws(() => validateComputerUseSettings({ version: 1, enabled: true, mode: "full" }), /control mode/);
  assert.throws(
    () => validateComputerUseSettings({ version: 1, enabled: true, mode: "ask", extra: true }),
    /Unsupported/,
  );
});

test("policy grants local sessions, rejects channels, and enforces lease revisions", () => {
  let now = 1_000;
  let sequence = 0;
  const policy = new DesktopPolicyEngine({ version: 1, enabled: true, mode: "ask" }, true, {
    now: () => now,
    createId: () => `lease-${++sequence}`,
  });
  assert.equal(policy.getSnapshot().enabled, true);
  assert.throws(() => policy.grantSession("remote", "interact", "channel"), /local-only/);
  const lease = policy.grantSession("local", "interact", "local");
  assert.equal(lease.permission, "interact");
  assert.equal(policy.getLeaseForSession("local")?.id, lease.id);
  assert.equal(
    policy.assertRequest(
      { sessionId: "local", capabilityLeaseId: lease.id, policyRevision: lease.policyRevision, requestId: "r1" },
      "read",
    ).id,
    lease.id,
  );
  assert.throws(
    () =>
      policy.assertRequest(
        { sessionId: "other", capabilityLeaseId: lease.id, policyRevision: lease.policyRevision, requestId: "r2" },
        "read",
      ),
    /lease/,
  );
  now += 16 * 60 * 1_000;
  assert.throws(
    () =>
      policy.assertRequest(
        { sessionId: "local", capabilityLeaseId: lease.id, policyRevision: lease.policyRevision, requestId: "r3" },
        "read",
      ),
    /expired/,
  );
});

test("disabling Computer Use revokes every session grant", () => {
  const policy = new DesktopPolicyEngine({ version: 1, enabled: true, mode: "ask" }, true);
  policy.grantSession("local", "read", "local");
  policy.update({ version: 1, enabled: false, mode: "ask" }, true);
  assert.deepEqual(policy.getSnapshot().sessionPermissions, {});
  assert.throws(() => policy.issueLease("local"), /no Computer Use permission/);
});
