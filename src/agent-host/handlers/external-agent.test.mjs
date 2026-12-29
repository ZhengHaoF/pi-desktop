import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { createExternalAgentHandlers } = await importTestBundle("external-agent-handlers", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: 'export { createExternalAgentHandlers } from "./external-agent.ts";',
  },
});

function fixture() {
  const calls = [];
  const auditLimits = [];
  const handlers = createExternalAgentHandlers({
    snapshot: () => ({ state: "disabled", port: 8789, url: "", enabled: false, token: "t" }),
    setConfig: async (patch) => {
      calls.push(patch);
      return { state: "disabled", port: patch.port ?? 8789, url: "", enabled: patch.enabled ?? false, token: "t" };
    },
    rotateToken: async () => ({ state: "disabled", port: 8789, url: "", enabled: false, token: "t2" }),
    auditLog: (limit) => {
      auditLimits.push(limit);
      const all = [
        {
          ts: 300,
          kind: "autoApproval",
          method: "confirm",
          allowed: true,
          ok: true,
          title: "Newest",
          sessionId: "sess-newest-1234",
          token: "should-not-leak",
        },
        { ts: 200, kind: "call", tool: "pi_call", method: "sessions.list", mutating: false, allowed: true, ok: true },
        { ts: 100, kind: "call", tool: "pi_capabilities", allowed: true, ok: true },
      ];
      return all.slice(0, limit);
    },
  });
  return { handlers, calls, auditLimits };
}

test("setConfig rejects ports outside 1024-65535 with INVALID_ARGUMENT", async () => {
  const { handlers, calls } = fixture();
  for (const port of [0, 80, 1023, 65536, 70000, 8789.5]) {
    await assert.rejects(handlers.setConfig({ port }), (error) => error.code === "INVALID_ARGUMENT", String(port));
  }
  assert.equal(calls.length, 0);
  await handlers.setConfig({ port: 1024 });
  await handlers.setConfig({ port: 65535 });
  await handlers.setConfig({ enabled: true });
  assert.deepEqual(calls, [{ port: 1024 }, { port: 65535 }, { enabled: true }]);
});

test("audit returns newest-first merged entries, honours limit, and strips token", async () => {
  const { handlers, auditLimits } = fixture();
  const all = await handlers.audit();
  assert.deepEqual(auditLimits, [50]);
  assert.deepEqual(
    all.entries.map((e) => e.ts),
    [300, 200, 100],
  );
  assert.equal(all.entries[0].kind, "autoApproval");
  assert.equal(all.entries[0].title, "Newest");
  assert.equal("token" in all.entries[0], false);
  assert.equal(JSON.stringify(all).includes("should-not-leak"), false);

  const limited = await handlers.audit({ limit: 1 });
  assert.deepEqual(auditLimits, [50, 1]);
  assert.equal(limited.entries.length, 1);
  assert.equal(limited.entries[0].ts, 300);

  const clamped = await handlers.audit({ limit: 9999 });
  assert.deepEqual(auditLimits, [50, 1, 200]);
  assert.equal(clamped.entries.length, 3);

  await assert.rejects(handlers.audit({ limit: 0 }), (e) => e.code === "INVALID_ARGUMENT");
  await assert.rejects(handlers.audit({ limit: 1.5 }), (e) => e.code === "INVALID_ARGUMENT");
});
