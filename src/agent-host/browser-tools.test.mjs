import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { importTestBundle } from "#test-bundle";

const root = mkdtempSync(path.join(tmpdir(), "pi-browser-tools-validation-"));
process.env.PI_DESKTOP_USER_DATA = root;
test.after(() => rmSync(root, { recursive: true, force: true }));

const {
  createBrowserToolDefinitions,
  browserAgentRuntime,
  parentRpcCalls,
  setAgentSessionSource,
  MainProcessRpcError,
} = await importTestBundle("browser-tools-validation", {
  packages: "external",
  stdin: {
    contents: [
      'export {createBrowserToolDefinitions} from "./browser-tools.ts";',
      'export {browserAgentRuntime} from "./browser-agent-runtime.ts";',
      'export {calls as parentRpcCalls} from "./parent-rpc";',
      'export {setAgentSessionSource} from "./session-source.ts";',
      'export {MainProcessRpcError} from "./parent-rpc";',
    ].join("\n"),
    resolveDir: import.meta.dirname,
    loader: "ts",
  },
  plugins: [
    {
      name: "browser-tools-rpc-stub",
      setup(build) {
        build.onResolve({ filter: /^\.\/parent-rpc$/ }, () => ({
          path: "parent-rpc",
          namespace: "browser-tools-rpc-stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "browser-tools-rpc-stub" }, () => ({
          contents: `
              export const calls = [];
              export async function callMain(method, params) {
                calls.push({ method, params });
                const script = globalThis.__browserRpcScript;
                if (Array.isArray(script) && script.length) {
                  const step = script.shift();
                  if (step instanceof Error) throw step;
                  return step;
                }
                throw new Error("Unexpected Main call during parameter validation: " + method);
              }
              export class MainProcessRpcError extends Error {
                constructor(value) {
                  const recovery = value && value.recovery
                    ? " Recovery: " + value.recovery.remediation + "; reason=" + value.recovery.reason +
                      "; retryable=" + value.recovery.retryable + "."
                    : "";
                  super(value && value.code ? value.code + ": " + value.message + "." + recovery : String(value && value.message));
                  this.name = "MainProcessRpcError";
                  this.code = value && value.code;
                  this.retryable = Boolean(value && value.retryable === true);
                  this.recovery = value && value.recovery ? structuredClone(value.recovery) : undefined;
                  this.details = value && value.details ? structuredClone(value.details) : undefined;
                }
              }
            `,
        }));
      },
    },
  ],
});

const tabId = "123e4567-e89b-12d3-a456-426614174000";

function newContext() {
  const manager = SessionManager.inMemory(root);
  setAgentSessionSource(manager, "local");
  browserAgentRuntime.beginTurn(manager.getSessionId(), "local");
  return { sessionManager: manager };
}

test("browser_input and browser_pointer report all missing required parameters at once", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const inputTool = tools.find((entry) => entry.name === "browser_input");
  const pointerTool = tools.find((entry) => entry.name === "browser_pointer");
  const ctx = newContext();

  parentRpcCalls.length = 0;
  await assert.rejects(
    () => inputTool.execute("type-missing", { action: "type", tabId, ref: "e1" }, undefined, undefined, ctx),
    (error) => {
      assert.match(error.message, /^INVALID_BROWSER_REQUEST:/);
      assert.match(error.message, /Missing required parameter\(s\) for action "type": snapshotId, generation, text/);
      assert.match(error.message, /browser_inspect/);
      return true;
    },
  );

  await assert.rejects(
    () => pointerTool.execute("click-missing", { action: "click", tabId }, undefined, undefined, ctx),
    (error) => {
      assert.match(error.message, /^INVALID_BROWSER_REQUEST:/);
      assert.match(error.message, /Missing required parameter\(s\) for action "click": ref, snapshotId, generation/);
      return true;
    },
  );

  await assert.rejects(
    () => pointerTool.execute("drag-missing", { action: "drag", tabId, fromRef: "e1" }, undefined, undefined, ctx),
    (error) => {
      assert.match(error.message, /^INVALID_BROWSER_REQUEST:/);
      assert.match(error.message, /Missing required parameter\(s\) for action "drag": toRef, snapshotId, generation/);
      return true;
    },
  );
  assert.equal(parentRpcCalls.length, 0);
});

test("multi-action tools validate all required parameters and advertise snapshotId and generation", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const inspectTool = tools.find((entry) => entry.name === "browser_inspect");
  const pointerTool = tools.find((entry) => entry.name === "browser_pointer");
  const inputTool = tools.find((entry) => entry.name === "browser_input");
  const jsTool = tools.find((entry) => entry.name === "browser_js");
  const networkTool = tools.find((entry) => entry.name === "browser_network");
  const ctx = newContext();

  assert.match(inspectTool.description, /snapshotId and generation/);
  assert.match(pointerTool.description, /snapshotId, generation/);
  assert.match(inputTool.description, /snapshotId, generation/);
  assert.ok(inspectTool.promptGuidelines.some((line) => /snapshotId and generation/.test(line)));

  parentRpcCalls.length = 0;
  await assert.rejects(
    () => jsTool.execute("js-missing", { action: "execute", tabId }, undefined, undefined, ctx),
    (error) => {
      assert.match(error.message, /Missing required parameter\(s\) for action "execute": intent, source$/);
      return true;
    },
  );
  await assert.rejects(
    () => networkTool.execute("replay-missing", { action: "replay", tabId }, undefined, undefined, ctx),
    (error) => {
      assert.match(error.message, /Missing required parameter\(s\) for action "replay": networkRequestId, reason$/);
      return true;
    },
  );
  assert.equal(parentRpcCalls.length, 0);
});

test("browser_tab navigate without a tabId points at browser_tab open", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const tabTool = tools.find((entry) => entry.name === "browser_tab");
  const ctx = newContext();

  parentRpcCalls.length = 0;
  await assert.rejects(
    () =>
      tabTool.execute(
        "navigate-missing-tab",
        { action: "navigate", url: "https://example.test/page" },
        undefined,
        undefined,
        ctx,
      ),
    (error) => {
      assert.match(error.message, /Missing required parameter\(s\) for action "navigate": tabId/);
      assert.match(error.message, /if no Browser tab is open yet, create one with browser_tab action="open"/);
      return true;
    },
  );
  assert.equal(parentRpcCalls.length, 0);
});

test("browserCall rewrites the surfaced error after the automatic transient retry is exhausted", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const tabTool = tools.find((entry) => entry.name === "browser_tab");
  const ctx = newContext();
  const transientStep = () =>
    new MainProcessRpcError({
      code: "NAVIGATION_FAILED",
      message: "Browser navigation failed",
      retryable: true,
      recovery: { retryable: true, reason: "transient-network", remediation: "wait-and-retry-once", retryAfterMs: 0 },
      details: { netError: "ERR_NETWORK_CHANGED" },
    });

  // First callMain is the capabilities preflight; the two navigation attempts
  // (initial + automatic retry) both fail transiently.
  globalThis.__browserRpcScript = [
    { snapshot: { revision: 1 }, lease: { id: "lease-1", permission: "read" } },
    transientStep(),
    transientStep(),
  ];
  try {
    await assert.rejects(
      () =>
        tabTool.execute(
          "open-exhausted",
          { action: "open", url: "https://example.test/retry-exhausted" },
          undefined,
          undefined,
          ctx,
        ),
      (error) => {
        assert.equal(error.code, "NAVIGATION_FAILED");
        assert.equal(error.retryable, false);
        assert.deepEqual(error.recovery, { retryable: false, reason: "policy-denied", remediation: "ask-user" });
        assert.equal(error.details.netError, "ERR_NETWORK_CHANGED");
        assert.match(error.message, /the single automatic retry already ran and failed/);
        assert.match(error.message, /browser_tab list/);
        assert.doesNotMatch(error.message, /wait-and-retry-once/);
        return true;
      },
    );
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});
