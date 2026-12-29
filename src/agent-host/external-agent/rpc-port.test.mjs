import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const bundle = await importTestBundle("external-agent-rpc-port", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: [
      'export { createExternalAgentRpcPort } from "./rpc-port.ts";',
      'export { ExternalAgentAudit } from "./policy.ts";',
      'export { createRpcServer } from "../../contract/rpc.ts";',
    ].join("\n"),
  },
});
const { createExternalAgentRpcPort, ExternalAgentAudit, createRpcServer } = bundle;

function setup(t, handlers) {
  const server = createRpcServer();
  server.handle(handlers);
  const audit = new ExternalAgentAudit();
  const port = createExternalAgentRpcPort(server, audit);
  t.after(() => port.dispose());
  return { server, audit, port };
}

test("allowed method passes through the real server and is audited", async (t) => {
  const { audit, port } = setup(t, {
    "host.ping": async () => ({ ok: true }),
  });
  assert.deepEqual(await port.call("host.ping"), { ok: true });
  const entries = audit.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].method, "host.ping");
  assert.equal(entries[0].allowed, true);
  assert.equal(entries[0].ok, true);
  assert.equal(typeof entries[0].ms, "number");
});

test("denied method throws before reaching the server and is audited", async (t) => {
  let hits = 0;
  const { audit, port } = setup(t, {
    "auth.setApiKey": async () => {
      hits += 1;
      return {};
    },
  });
  await assert.rejects(port.call("auth.setApiKey", { key: "x" }), /denied/);
  assert.equal(hits, 0);
  const entries = audit.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].allowed, false);
  assert.equal(entries[0].ok, false);
});

test("agent.command with a forbidden type is rejected before the server", async (t) => {
  let hits = 0;
  const { audit, port } = setup(t, {
    "agent.command": async () => {
      hits += 1;
      return null;
    },
  });
  await assert.rejects(
    port.call("agent.command", { sessionId: "s1", command: { type: "set_default_model" } }),
    /agent\.command payload/,
  );
  assert.equal(hits, 0);
  const denied = audit.list().at(-1);
  assert.equal(denied.method, "agent.command");
  assert.equal(denied.allowed, false);
  assert.equal(denied.ok, false);

  // An allowed prompt type goes through.
  await port.call("agent.command", { sessionId: "s1", command: { type: "prompt", message: "hi" } });
  assert.equal(hits, 1);
});

test("per-call timeout rejects a slow handler", async (t) => {
  const { audit, port } = setup(t, {
    "system.home": async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { home: "/tmp" };
    },
  });
  await assert.rejects(port.call("system.home", undefined, { timeoutMs: 20 }), /timed out/i);
  const entry = audit.list().at(-1);
  assert.equal(entry.method, "system.home");
  assert.equal(entry.ok, false);
});

test("agent.events emitted on the server reach onEvents subscribers", async (t) => {
  const { server, port } = setup(t, {
    "system.home": async () => ({ home: "/tmp" }),
  });
  const seen = [];
  port.onEvents((event) => seen.push(event));
  // A round-trip after subscribing guarantees the subscribe frame landed.
  await port.call("system.home");
  server.emit("agent.events", "sess-1", { type: "extension_ui_request", id: "r1", method: "ask" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].topic, "agent.events");
  assert.equal(seen[0].key, "sess-1");
  assert.equal(seen[0].data.id, "r1");
});

test("params with a non-empty hostId are rejected as cross-host access", async (t) => {
  let hits = 0;
  const { audit, port } = setup(t, {
    "files.read": async () => {
      hits += 1;
      return {};
    },
    "git.status": async () => {
      hits += 1;
      return {};
    },
  });
  await assert.rejects(
    port.call("files.read", { path: "/f.txt", hostId: "peer-1" }),
    /cross-host access is not available on the external-agent plane/,
  );
  await assert.rejects(port.call("git.status", { path: "/repo", hostId: "peer-1" }), /cross-host/);
  assert.equal(hits, 0);
  const denied = audit.list().filter((e) => !e.allowed);
  assert.equal(denied.length, 2);
  // Empty hostId stays local and passes.
  await port.call("files.read", { path: "/f.txt", hostId: "" });
  assert.equal(hits, 1);
});

test("sessions.remote* methods are denied by the allowlist", async (t) => {
  const { port } = setup(t, { "sessions.remoteList": async () => ({}) });
  await assert.rejects(port.call("sessions.remoteList", { hostId: "h", projectId: "p" }), /denied/);
});
