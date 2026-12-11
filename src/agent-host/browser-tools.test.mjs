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

const { createBrowserToolDefinitions, browserAgentRuntime, parentRpcCalls, setAgentSessionSource } =
  await importTestBundle("browser-tools-validation", {
    packages: "external",
    stdin: {
      contents: [
        'export {createBrowserToolDefinitions} from "./browser-tools.ts";',
        'export {browserAgentRuntime} from "./browser-agent-runtime.ts";',
        'export {calls as parentRpcCalls} from "./parent-rpc";',
        'export {setAgentSessionSource} from "./session-source.ts";',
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
                throw new Error("Unexpected Main call during parameter validation: " + method);
              }
              export class MainProcessRpcError extends Error {}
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
