import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const root = mkdtempSync(path.join(tmpdir(), "pi-session-context-usage-"));
const agentDir = path.join(root, "agent");
const sessionDir = path.join(agentDir, "sessions");
const userDataDir = path.join(root, "desktop");
mkdirSync(sessionDir, { recursive: true });
mkdirSync(userDataDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
process.env.PI_DESKTOP_USER_DATA = userDataDir;
process.env.PI_OFFLINE = "1";
test.after(() => rmSync(root, { recursive: true, force: true }));

const fixtureModule = await importTestBundle("session-context-usage-handler", {
  packages: "external",
  stdin: {
    contents: 'export {createSessionHandlers} from "./sessions.ts";',
    resolveDir: import.meta.dirname,
    loader: "ts",
  },
  plugins: [
    {
      name: "controlled-context-usage-services",
      setup(build) {
        build.onResolve({ filter: /(?:^|\/)(rpc-manager|model-runtime)(?:\.ts)?$/ }, ({ path: specifier }) => ({
          path: path.basename(specifier).replace(/\.ts$/, ""),
          namespace: "context-usage-services",
        }));
        build.onLoad({ filter: /.*/, namespace: "context-usage-services" }, ({ path: name }) => ({
          loader: "js",
          contents:
            name === "rpc-manager"
              ? `export const getRpcSession = () => ({
                  isAlive: () => true,
                  inner: {},
                  async send(command) {
                    assertCommand(command);
                    return { contextUsage: null, model: { provider: "fixture", id: "fixture" } };
                  },
                });
                function assertCommand(command) {
                  if (command?.type !== "get_state") throw new Error("Unexpected agent command");
                }
                export const getRunningRpcSessionIds = () => [];
                export const getWaitingRpcSessionIds = () => [];`
              : `export const getSharedModelRuntime = async () => ({
                  getModel: (provider, id) =>
                    provider === "fixture" && id === "fixture" ? { contextWindow: 1_000 } : undefined,
                });`,
        }));
      },
    },
  ],
});

function usage(value) {
  return {
    input: value,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: value,
    cost: { input: value, output: 0, cacheRead: 0, cacheWrite: 0, total: value },
  };
}

test("sessions.get keeps historical context usage when the active runtime reading is unknown", async () => {
  const sessionId = "context-usage-session";
  const sessionPath = path.join(sessionDir, `${sessionId}.jsonl`);
  const timestamp = "2026-12-04T00:00:00.000Z";
  const entries = [
    { type: "session", version: 3, id: sessionId, timestamp, cwd: root },
    { type: "model_change", id: "model", parentId: null, timestamp, provider: "fixture", modelId: "fixture" },
    {
      type: "message",
      id: "user",
      parentId: "model",
      timestamp,
      message: { role: "user", content: "hello", timestamp: Date.parse(timestamp) },
    },
    {
      type: "message",
      id: "assistant",
      parentId: "user",
      timestamp,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "hi" }],
        api: "openai-completions",
        provider: "fixture",
        model: "fixture",
        stopReason: "stop",
        usage: usage(125),
        timestamp: Date.parse(timestamp) + 1,
      },
    },
  ];
  writeFileSync(sessionPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");

  const { createSessionHandlers } = fixtureModule;
  const handlers = createSessionHandlers({
    server: { emit() {} },
    managedProcesses: { activeForSession: () => [], stop() {} },
    clearSessionEventBinding() {},
  });
  const detail = await handlers.get({ id: sessionId, includeState: true });

  assert.equal(detail.agentState.state.contextUsage, null);
  assert.deepEqual(detail.stats.contextUsage, { tokens: 125, contextWindow: 1_000, percent: 12.5 });
});
