import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const {
  EXTERNAL_AGENT_ALLOWED_METHODS,
  ExternalAgentAudit,
  isExternalAgentMethodAllowed,
  isExternalAgentMutatingMethod,
} = await importTestBundle("external-agent-policy", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: 'export * from "./policy.ts";',
  },
});

test("allowlist covers the work surface and contains no wildcards", () => {
  for (const method of [
    "host.ping",
    "system.home",
    "sessions.list",
    "sessions.get",
    "agent.new",
    "agent.command",
    "agent.state",
    "files.read",
    "files.download",
    "projects.create",
    "worktrees.create",
    "git.status",
    "processes.list",
    "staticHosting.list",
    "models.list",
    "models.catalog",
    "skills.list",
    "plugins.list",
    "plugins.set",
    "mcp.config.get",
    "mcp.resource.read",
    "herdr.snapshot",
    "herdr.agent.prompt",
    "herdr.terminal.open",
    "sessions.mirrorList",
    "sessions.mirrorContext",
    "scheduledTasks.runNow",
  ]) {
    assert.equal(isExternalAgentMethodAllowed(method), true, method);
  }
  assert.equal(
    EXTERNAL_AGENT_ALLOWED_METHODS.some((m) => m.includes("*")),
    false,
  );
  assert.equal(new Set(EXTERNAL_AGENT_ALLOWED_METHODS).size, EXTERNAL_AGENT_ALLOWED_METHODS.length);
});

test("application-management plane is denied", () => {
  for (const method of [
    "auth.setApiKey",
    "auth.logout",
    "channels.loginStart",
    "channels.list",
    "remote.pair.create",
    "remote.settings.pull",
    "transfer.send",
    "settings.setAgentShell",
    "settings.setWebSearch",
    "modelsConfig.set",
    "models.preferences.set",
    "models.default.set",
    "models.routing.set",
    "models.multiAgent.set",
    "models.test",
    "herdr.runtime.configure",
    "host.toolchain",
    "system.allowRoot",
    "sessions.writerAcquire",
    "sessions.writerRelease",
    "sessions.remoteList",
    "sessions.remoteContext",
    "sessions.remoteSummary",
    "herdr.terminal.input",
  ]) {
    assert.equal(isExternalAgentMethodAllowed(method), false, method);
  }
});

test("unknown and wildcard-looking method strings are denied", () => {
  assert.equal(isExternalAgentMethodAllowed("sessions.*"), false);
  assert.equal(isExternalAgentMethodAllowed("foo.bar"), false);
  assert.equal(isExternalAgentMethodAllowed(""), false);
  assert.equal(isExternalAgentMethodAllowed(undefined), false);
  assert.equal(isExternalAgentMethodAllowed(42), false);
});

test("mutating classification separates writes from reads", () => {
  assert.equal(isExternalAgentMutatingMethod("agent.new"), true);
  assert.equal(isExternalAgentMutatingMethod("sessions.delete"), true);
  assert.equal(isExternalAgentMutatingMethod("processes.stop"), true);
  assert.equal(isExternalAgentMutatingMethod("sessions.list"), false);
  assert.equal(isExternalAgentMutatingMethod("files.read"), false);
  assert.equal(isExternalAgentMutatingMethod("models.catalog"), false);
});

test("audit ring is bounded and defaults mutating from the method", () => {
  const audit = new ExternalAgentAudit(3);
  audit.record({ tool: "pi_call", method: "sessions.list", allowed: true, ok: true });
  audit.record({ tool: "pi_call", method: "agent.new", allowed: true, ok: true });
  audit.record({ tool: "pi_call", method: "auth.setApiKey", allowed: false });
  audit.record({ tool: "pi_call", method: "sessions.delete", allowed: true, ok: false, error: "boom" });
  const entries = audit.list();
  assert.equal(entries.length, 3);
  assert.equal(entries[0].method, "agent.new");
  assert.equal(entries[0].mutating, true);
  assert.equal(entries[1].allowed, false);
  assert.equal(entries[2].error, "boom");
  assert.equal(typeof entries[2].ts, "number");
});
