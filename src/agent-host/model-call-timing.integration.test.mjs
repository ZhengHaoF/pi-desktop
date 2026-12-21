import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionServices,
  createAgentSessionFromServices,
} from "@earendil-works/pi-coding-agent";
import { createModelCallTimingExtension } from "./model-call-timing.ts";

const usage = {
  input: 3,
  output: 2,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 5,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

test("timing extension persists modelCall into the session file messages", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-timing-"));
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    refreshOnCreate: false,
    credentials: {
      async read() {},
      async list() {
        return [];
      },
      async modify() {
        throw Error("read-only");
      },
      async delete() {
        throw Error("read-only");
      },
    },
  });
  await runtime.setRuntimeApiKey("anthropic", "fixture");
  const manager = SessionManager.create(root, path.join(root, "sessions"));
  const services = await createAgentSessionServices({
    cwd: root,
    agentDir: root,
    modelRuntime: runtime,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off", retry: { enabled: false } }),
    resourceLoaderOptions: {
      noSkills: true,
      noContextFiles: true,
      noThemes: true,
      noPromptTemplates: true,
      extensionFactories: [createModelCallTimingExtension()],
    },
  });
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    tools: [],
    model: runtime.getModel("anthropic", "claude-sonnet-5-5"),
  });
  t.after(() => {
    session.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  await session.bindExtensions({ mode: "rpc" });
  session.agent.streamFunction = (model) => {
    const stream = createAssistantMessageEventStream();
    const partial = {
      role: "assistant",
      provider: model.provider,
      model: model.id,
      api: model.api,
      content: [],
      stopReason: "pending",
      timestamp: Date.now(),
      usage: { ...usage, output: 0 },
    };
    const finalMessage = {
      ...partial,
      content: [{ type: "text", text: "hello" }],
      stopReason: "stop",
      usage,
    };
    setTimeout(() => stream.push({ type: "start", partial }), 10);
    setTimeout(
      () =>
        stream.push({
          type: "text_delta",
          delta: "hello",
          partial: { ...partial, content: [{ type: "text", text: "hello" }] },
        }),
      80,
    );
    setTimeout(() => {
      stream.push({ type: "done", reason: "stop", message: finalMessage });
      stream.end();
    }, 200);
    return stream;
  };
  await session.prompt("hi");
  const branch = manager.getBranch();
  const assistant = branch.find((e) => e.type === "message" && e.message.role === "assistant");
  assert.ok(assistant, "assistant message persisted");
  const { modelCall } = assistant.message.usage;
  assert.ok(modelCall, `modelCall persisted, usage=${JSON.stringify(assistant.message.usage)}`);
  assert.ok(modelCall.durationMs >= 100, `durationMs=${modelCall.durationMs}`);
  assert.ok(modelCall.firstTokenMs >= 30 && modelCall.firstTokenMs <= modelCall.durationMs, JSON.stringify(modelCall));
});
