import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { importTestBundle } from "#test-bundle";

const root = mkdtempSync(path.join(tmpdir(), "pi-browser-screenshot-save-"));
process.env.PI_DESKTOP_USER_DATA = root;
test.after(() => rmSync(root, { recursive: true, force: true }));

const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB5sAAAAASUVORK5CYII=";
const jpegBase64 =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

const { createBrowserToolDefinitions, browserAgentRuntime, parentRpcCalls, setAgentSessionSource } =
  await importTestBundle("browser-screenshot-save", {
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
        name: "browser-screenshot-rpc-stub",
        setup(build) {
          build.onResolve({ filter: /^\.\/parent-rpc$/ }, () => ({
            path: "parent-rpc",
            namespace: "browser-screenshot-rpc-stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "browser-screenshot-rpc-stub" }, () => ({
            contents: `
              export const calls = [];
              export async function callMain(method, params) {
                calls.push({ method, params });
                if (method === "browser.capabilities") {
                  return {
                    snapshot: { revision: 1 },
                    lease: { id: "lease", sessionId: params.sessionId, permission: "read", policyRevision: 1, expiresAt: Date.now() + 60_000 },
                  };
                }
                if (method === "browser.screenshot") {
                  const isJpeg = params.format === "jpeg";
                  return {
                    tabId: params.tabId,
                    mode: params.mode ?? "viewport",
                    width: 800,
                    height: 600,
                    generation: 3,
                    mime: isJpeg ? "image/jpeg" : "image/png",
                    base64: isJpeg ? ${JSON.stringify(jpegBase64)} : ${JSON.stringify(pngBase64)},
                  };
                }
                if (method === "browser.visualCompare") {
                  return {
                    different: true,
                    mismatchRatio: 0.25,
                    ...(params.includeDiff ? { diff: { mime: "image/png", base64: ${JSON.stringify(pngBase64)} } } : {}),
                  };
                }
                throw new Error("Unexpected Main call: " + method);
              }
              export class MainProcessRpcError extends Error {}
            `,
          }));
        },
      },
    ],
  });

const tabId = "123e4567-e89b-12d3-a456-426614174000";

function newSession(workspace) {
  const manager = SessionManager.inMemory(workspace);
  setAgentSessionSource(manager, "local");
  browserAgentRuntime.beginTurn(manager.getSessionId(), "local");
  return manager;
}

test("browser_screenshot omits disk write without path and saves PNG/JPEG inside project when path is provided", async () => {
  const projectDir = path.join(root, "project");
  const secondaryDir = path.join(root, "docs-repo");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(secondaryDir, { recursive: true });

  const screenshotTool = createBrowserToolDefinitions({
    cwd: projectDir,
    allowedRoots: [projectDir, secondaryDir],
    canWriteFiles: () => true,
  }).find((entry) => entry.name === "browser_screenshot");

  const inlineManager = newSession(projectDir);
  parentRpcCalls.length = 0;
  const inlineResult = await screenshotTool.execute("inline", { action: "capture", tabId }, undefined, undefined, {
    sessionManager: inlineManager,
  });
  assert.doesNotMatch(inlineResult.content[0].text, /saved to/);
  assert.equal(inlineResult.content[1].type, "image");

  const saveManager = newSession(projectDir);
  parentRpcCalls.length = 0;
  const pngResult = await screenshotTool.execute(
    "save-png",
    { action: "capture", tabId, path: "docs/images/page-1.png" },
    undefined,
    undefined,
    { sessionManager: saveManager },
  );
  const savedPngPath = path.join(projectDir, "docs", "images", "page-1.png");
  assert.equal(existsSync(savedPngPath), true);
  assert.deepEqual(readFileSync(savedPngPath), Buffer.from(pngBase64, "base64"));
  assert.match(pngResult.content[0].text, /saved to docs\/images\/page-1\.png/);
  assert.equal(pngResult.content[1].type, "image");

  const jpgResult = await screenshotTool.execute(
    "save-jpg",
    { action: "capture", tabId, path: path.join(secondaryDir, "shots", "route.jpg") },
    undefined,
    undefined,
    { sessionManager: saveManager },
  );
  const screenshotRpc = parentRpcCalls.filter((call) => call.method === "browser.screenshot").at(-1);
  assert.equal(screenshotRpc.params.format, "jpeg");
  const savedJpgPath = path.join(secondaryDir, "shots", "route.jpg");
  assert.deepEqual(readFileSync(savedJpgPath), Buffer.from(jpegBase64, "base64"));
  assert.match(jpgResult.content[0].text, /saved to /);

  const compareResult = await screenshotTool.execute(
    "save-diff",
    {
      action: "compare",
      left: { tabId },
      right: { tabId },
      includeDiff: true,
      path: "docs/images/diff.png",
    },
    undefined,
    undefined,
    { sessionManager: saveManager },
  );
  assert.deepEqual(readFileSync(path.join(projectDir, "docs", "images", "diff.png")), Buffer.from(pngBase64, "base64"));
  assert.match(compareResult.content[0].text, /"savedPath": "docs\/images\/diff\.png"/);
});

test("browser_screenshot rejects path writes when write permission is denied, path escapes project, or session is remote-only", async () => {
  const projectDir = path.join(root, "guarded-project");
  mkdirSync(projectDir, { recursive: true });
  const manager = newSession(projectDir);

  const readOnlyTool = createBrowserToolDefinitions({
    cwd: projectDir,
    canWriteFiles: () => false,
  }).find((entry) => entry.name === "browser_screenshot");
  parentRpcCalls.length = 0;
  await assert.rejects(
    readOnlyTool.execute("denied-write", { action: "capture", tabId, path: "docs/p1.png" }, undefined, undefined, {
      sessionManager: manager,
    }),
    /TOOL_PERMISSION_DENIED/,
  );
  assert.equal(parentRpcCalls.length, 0);

  const writableTool = createBrowserToolDefinitions({
    cwd: projectDir,
    canWriteFiles: () => true,
  }).find((entry) => entry.name === "browser_screenshot");
  await assert.rejects(
    writableTool.execute("traversal", { action: "capture", tabId, path: "../outside.png" }, undefined, undefined, {
      sessionManager: manager,
    }),
    /TOOL_PERMISSION_DENIED/,
  );
  await assert.rejects(
    writableTool.execute(
      "compare-no-diff",
      { action: "compare", left: { tabId }, right: { tabId }, path: "docs/diff.png" },
      undefined,
      undefined,
      { sessionManager: manager },
    ),
    /includeDiff=true/,
  );
  assert.equal(parentRpcCalls.length, 0);

  const remoteTool = createBrowserToolDefinitions({
    cwd: projectDir,
    canWriteFiles: () => true,
    remoteOnly: true,
  }).find((entry) => entry.name === "browser_screenshot");
  await assert.rejects(
    remoteTool.execute("remote-only", { action: "capture", tabId, path: "docs/p1.png" }, undefined, undefined, {
      sessionManager: manager,
    }),
    /remote-only/,
  );
  assert.equal(parentRpcCalls.length, 0);
});
