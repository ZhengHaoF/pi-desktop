import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { ExternalAgentController } = await importTestBundle("external-agent-controller", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: 'export { ExternalAgentController } from "./controller.ts";',
  },
});

const { fetch } = globalThis;

function makeController(t, statuses) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "pi-external-agent-"));
  const controller = new ExternalAgentController({
    dataDir,
    version: "9.9.9",
    allowEphemeralPort: true,
    onStatus: (status) => statuses.push(status),
  });
  t.after(() => controller.dispose());
  return { controller, dataDir };
}

test("defaults to disabled and reports an empty url", async (t) => {
  const { controller } = makeController(t, []);
  assert.equal(controller.status().state, "disabled");
  assert.equal(controller.status().port, 8789);
  assert.equal(controller.status().url, "");
});

test("starts on loopback when enabled and serves pi_capabilities with the persisted token", async (t) => {
  const statuses = [];
  const { controller, dataDir } = makeController(t, statuses);
  const snapshot = await controller.setConfig({ enabled: true, port: 0 });
  assert.equal(snapshot.state, "running");
  assert.equal(snapshot.enabled, true);
  assert.match(snapshot.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.ok(snapshot.token.length >= 32);
  assert.ok(statuses.some((s) => s.state === "running"));

  // Token persisted to its own file, never to the config file.
  const tokenFile = path.join(dataDir, "external-agent.json");
  assert.equal(JSON.parse(readFileSync(tokenFile, "utf8")).token, snapshot.token);
  assert.equal(readFileSync(path.join(dataDir, "external-agent-config.json"), "utf8").includes(snapshot.token), false);

  const res = await fetch(snapshot.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${snapshot.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const tools = (await res.json()).result.tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["pi_capabilities"],
  );

  // Disabling stops the server again.
  const disabled = await controller.setConfig({ enabled: false });
  assert.equal(disabled.state, "disabled");
  assert.equal(disabled.url, "");
  await assert.rejects(fetch(snapshot.url, { method: "POST", body: "{}" }));
});

test("rotateToken regenerates the persisted token and the old one stops working", async (t) => {
  const { controller } = makeController(t, []);
  const before = await controller.setConfig({ enabled: true, port: 0 });
  const after = await controller.rotateToken();
  assert.notEqual(after.token, before.token);
  assert.equal(after.state, "running");

  const stale = await fetch(after.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${before.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(stale.status, 401);
  const fresh = await fetch(after.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${after.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(fresh.status, 200);
});

test("reports port-conflict when the port is already taken", async (t) => {
  const first = makeController(t, []);
  const running = await first.controller.setConfig({ enabled: true, port: 0 });
  const takenPort = first.controller.status().port;
  assert.ok(takenPort > 0);
  assert.match(running.url, new RegExp(`:${takenPort}/mcp$`));

  const second = makeController(t, []);
  const conflicted = await second.controller.setConfig({ enabled: true, port: takenPort });
  assert.equal(conflicted.state, "port-conflict");
  assert.match(conflicted.detail ?? "", /already in use/);
});

test("tools factory receives the controller audit and its tools are listed", async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "pi-external-agent-"));
  let factoryAudit = null;
  const controller = new ExternalAgentController({
    dataDir,
    version: "9.9.9",
    allowEphemeralPort: true,
    tools: (audit) => {
      factoryAudit = audit;
      return [
        {
          name: "pi_probe",
          description: "probe tool",
          inputSchema: { type: "object", properties: {} },
          handler: () => ({ ok: true }),
        },
      ];
    },
  });
  t.after(() => controller.dispose());
  const snapshot = await controller.setConfig({ enabled: true, port: 0 });
  assert.equal(snapshot.state, "running");
  assert.equal(factoryAudit, controller.audit);
  const res = await fetch(snapshot.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${snapshot.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const tools = (await res.json()).result.tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["pi_probe"],
  );
});

test("token file is created lazily and config persists across controller instances", async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "pi-external-agent-"));
  const first = new ExternalAgentController({ dataDir, version: "9.9.9", allowEphemeralPort: true });
  t.after(() => first.dispose());
  assert.equal(existsSync(path.join(dataDir, "external-agent.json")), false);
  const snapshot = await first.setConfig({ enabled: true, port: 0 });
  assert.ok(existsSync(path.join(dataDir, "external-agent.json")));
  await first.setConfig({ enabled: false });

  const second = new ExternalAgentController({ dataDir, version: "9.9.9", allowEphemeralPort: true });
  t.after(() => second.dispose());
  // Same persisted token, config restored (disabled here), no uiState involved.
  assert.equal(second.snapshot().token, snapshot.token);
  assert.equal(second.snapshot().enabled, false);
});

test("live port values outside 1024-65535 (and 0 without the test hook) reject", async (t) => {
  const { controller } = makeController(t, []);
  await assert.rejects(controller.setConfig({ enabled: true, port: 80 }), /invalid external-agent port/);
  await assert.rejects(controller.setConfig({ enabled: true, port: 70000 }), /invalid external-agent port/);
  await assert.rejects(controller.setConfig({ enabled: true, port: 8789.5 }), /invalid external-agent port/);

  const strictDir = mkdtempSync(path.join(tmpdir(), "pi-external-agent-strict-"));
  const strict = new ExternalAgentController({ dataDir: strictDir, version: "9.9.9" });
  t.after(() => strict.dispose());
  await assert.rejects(strict.setConfig({ enabled: true, port: 0 }), /invalid external-agent port/);
});

test("previous tools set is disposed when the server restarts (rotateToken)", async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "pi-external-agent-dispose-"));
  let disposedCount = 0;
  const controller = new ExternalAgentController({
    dataDir,
    version: "9.9.9",
    allowEphemeralPort: true,
    tools: () => ({
      tools: [
        {
          name: "pi_probe",
          description: "probe tool",
          inputSchema: { type: "object", properties: {} },
          handler: () => ({ ok: true }),
        },
      ],
      dispose: () => {
        disposedCount += 1;
      },
    }),
  });
  t.after(() => controller.dispose());
  await controller.setConfig({ enabled: true, port: 0 });
  assert.equal(disposedCount, 0);
  await controller.rotateToken();
  assert.equal(disposedCount, 1);
  await controller.setConfig({ enabled: false });
  assert.equal(disposedCount, 2);
});

test("fallback settings persist beside enabled/port and never restart a running server", async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "pi-external-agent-fallback-"));
  let factoryCalls = 0;
  let disposedCount = 0;
  const controller = new ExternalAgentController({
    dataDir,
    version: "9.9.9",
    allowEphemeralPort: true,
    tools: () => {
      factoryCalls += 1;
      return {
        tools: [
          {
            name: "pi_probe",
            description: "probe tool",
            inputSchema: { type: "object", properties: {} },
            handler: () => ({ ok: true }),
          },
        ],
        dispose: () => {
          disposedCount += 1;
        },
      };
    },
  });
  t.after(() => controller.dispose());
  assert.deepEqual(controller.getFallbackConfig(), { enabled: false, model: null });

  const started = await controller.setConfig({ enabled: true, port: 0 });
  const port = started.port;
  assert.equal(started.fallbackEnabled, false);
  assert.equal(started.fallbackModel, null);
  assert.equal(factoryCalls, 1);

  const changed = await controller.setConfig({
    fallbackEnabled: true,
    fallbackModel: { provider: "backup", modelId: "b" },
  });
  assert.equal(changed.state, "running");
  assert.equal(changed.port, port, "fallback-only change must not restart on another port");
  assert.equal(changed.fallbackEnabled, true);
  assert.deepEqual(changed.fallbackModel, { provider: "backup", modelId: "b" });
  assert.equal(factoryCalls, 1, "tools factory must not run again for a fallback-only change");
  assert.equal(disposedCount, 0);
  assert.deepEqual(controller.getFallbackConfig(), {
    enabled: true,
    model: { provider: "backup", modelId: "b" },
  });

  const persisted = JSON.parse(readFileSync(path.join(dataDir, "external-agent-config.json"), "utf8"));
  assert.equal(persisted.enabled, true);
  assert.equal(persisted.port, 0, "the configured ephemeral port is persisted as-is");
  assert.equal(persisted.fallbackEnabled, true);
  assert.deepEqual(persisted.fallbackModel, { provider: "backup", modelId: "b" });

  const restored = new ExternalAgentController({ dataDir, version: "9.9.9", allowEphemeralPort: true });
  t.after(() => restored.dispose());
  assert.deepEqual(restored.getFallbackConfig(), {
    enabled: true,
    model: { provider: "backup", modelId: "b" },
  });
  assert.equal(restored.getConfig().fallbackEnabled, true);
  assert.equal(restored.snapshot().fallbackEnabled, true);
  assert.deepEqual(restored.snapshot().fallbackModel, { provider: "backup", modelId: "b" });
});

test("invalid live fallback model values reject instead of persisting", async (t) => {
  const { controller } = makeController(t, []);
  await assert.rejects(
    controller.setConfig({ fallbackModel: { provider: "", modelId: "b" } }),
    /fallbackModel\.provider/,
  );
  await assert.rejects(
    controller.setConfig({ fallbackModel: { provider: "p", modelId: "" } }),
    /fallbackModel\.modelId/,
  );
  await assert.rejects(controller.setConfig({ fallbackModel: "backup/b" }), /fallbackModel/);
  assert.deepEqual(controller.getFallbackConfig(), { enabled: false, model: null });
});

test("auditLog merges registered sources newest-first, capped, without token", async (t) => {
  const { controller } = makeController(t, []);
  controller.audit.record({ tool: "pi_call", method: "sessions.list", allowed: true, ok: true });
  const unregister = controller.registerAuditSource(() => [
    { ts: 9999999999999, kind: "autoApproval", method: "confirm", title: "Auto", sessionId: "sess-1234567890" },
    { ts: 1, kind: "autoApproval", method: "input", sessionId: "sess-old" },
  ]);
  const merged = controller.auditLog(50);
  assert.equal(merged[0].kind, "autoApproval");
  assert.equal(merged[0].title, "Auto");
  assert.equal(merged.at(-1).ts, 1);
  assert.ok(merged.some((e) => e.kind === "call" && e.tool === "pi_call"));
  assert.equal(controller.auditLog(1).length, 1);
  assert.equal(controller.auditLog(9999).length, merged.length);
  assert.equal(JSON.stringify(merged).includes(controller.snapshot().token), false);
  controller.recordAuditEntry({
    ts: 9999999999999,
    kind: "modelFallback",
    ok: true,
    fromModel: "primary/a",
    toModel: "backup/b",
    sessionId: "sess-fallback",
  });
  const withFallback = controller.auditLog(50);
  assert.equal(withFallback[0].kind, "modelFallback");
  assert.equal(withFallback[0].fromModel, "primary/a");
  assert.equal(withFallback[0].toModel, "backup/b");
  unregister();
  assert.equal(
    controller.auditLog(50).some((e) => e.kind === "autoApproval"),
    false,
  );
});
