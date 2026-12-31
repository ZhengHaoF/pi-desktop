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
  browserToolNamesForSnapshot,
  browserAgentRuntime,
  parentRpcCalls,
  setAgentSessionSource,
  MainProcessRpcError,
} = await importTestBundle("browser-tools-validation", {
  packages: "external",
  stdin: {
    contents: [
      'export {createBrowserToolDefinitions, browserToolNamesForSnapshot} from "./browser-tools.ts";',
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
              export async function callMain(method, params, timeoutMs) {
                calls.push({ method, params, timeoutMs });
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

const { AbortController } = globalThis;
const tabId = "123e4567-e89b-12d3-a456-426614174000";

function newContext() {
  const manager = SessionManager.inMemory(root);
  setAgentSessionSource(manager, "local");
  browserAgentRuntime.beginTurn(manager.getSessionId(), "local");
  return { sessionManager: manager };
}

test("browser_tab open allows the configured maximum navigation time", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const tabTool = tools.find((entry) => entry.name === "browser_tab");
  const ctx = newContext();
  parentRpcCalls.length = 0;
  globalThis.__browserRpcScript = [
    { snapshot: { revision: 1 }, lease: { id: "lease-open-timeout", permission: "read" } },
    { id: tabId, url: "http://localhost:8090/#/projectSetting", title: "Project settings" },
  ];

  try {
    await tabTool.execute(
      "open-navigation-deadline",
      { action: "open", url: "http://localhost:8090/#/projectSetting" },
      undefined,
      undefined,
      ctx,
    );
    const openCall = parentRpcCalls.find((call) => call.method === "browser.open");
    assert.equal(openCall?.timeoutMs, 315_000);
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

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

test("incident replay: exhausted open transient blocks the turn, a malformed navigate never consumes quota", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const tabTool = tools.find((entry) => entry.name === "browser_tab");
  const ctx = newContext();
  const sessionId = ctx.sessionManager.getSessionId();
  const url = "https://github.com/lightorigins/LightNav-0.5";
  const capabilities = { snapshot: { revision: 1 }, lease: { id: "lease-replay", permission: "read" } };
  const transientStep = () =>
    new MainProcessRpcError({
      code: "NAVIGATION_FAILED",
      message: "Browser navigation failed",
      retryable: true,
      recovery: { retryable: true, reason: "transient-network", remediation: "wait-and-retry-once", retryAfterMs: 0 },
      details: { netError: "ERR_NETWORK_CHANGED" },
    });

  try {
    // Reported step 1+2: open fails transiently, the automatic retry fails
    // too; the surfaced error must no longer advertise wait-and-retry-once.
    globalThis.__browserRpcScript = [capabilities, transientStep(), transientStep()];
    const openError = await tabTool.execute("replay-open", { action: "open", url }, undefined, undefined, ctx).then(
      () => null,
      (error) => error,
    );
    assert.ok(openError, "open should have rejected");
    assert.equal(openError.code, "NAVIGATION_FAILED");
    assert.match(openError.message, /the single automatic retry already ran and failed/);
    assert.doesNotMatch(openError.message, /wait-and-retry-once/);

    // Reported step 3: the malformed follow-up (navigate without tabId — the
    // failed open never created a tab). It is rejected at the tool layer and
    // must not consume any retry quota, refuting the report's attribution.
    const callsBeforeNavigate = parentRpcCalls.length;
    await assert.rejects(
      () => tabTool.execute("replay-navigate", { action: "navigate", url }, undefined, undefined, ctx),
      (error) => {
        assert.match(error.message, /Missing required parameter\(s\) for action "navigate": tabId/);
        assert.match(error.message, /browser_tab action="open"/);
        return true;
      },
    );
    assert.equal(parentRpcCalls.length, callsBeforeNavigate, "malformed navigate must not reach Main");
    assert.equal(
      browserAgentRuntime.getMetrics(sessionId).callCount,
      2,
      "malformed navigate consumed no attempt quota",
    );

    // Reported step 4: the "real retry" is denied — the budget was spent by
    // the automatic retry itself, not by the malformed call above.
    globalThis.__browserRpcScript = [capabilities];
    await assert.rejects(
      () => tabTool.execute("replay-retry", { action: "open", url }, undefined, undefined, ctx),
      (error) => {
        assert.equal(error.code, "BROWSER_RETRY_BLOCKED");
        assert.equal(error.recovery.reason, "policy-denied");
        assert.match(error.message, /An equivalent Browser call already failed/);
        return true;
      },
    );
    const metrics = browserAgentRuntime.getMetrics(sessionId);
    assert.equal(metrics.blockedRetries, 1);
    assert.equal(metrics.callCount, 2, "the blocked retry consumed no quota either");

    // The documented escape: a new user turn resets the budget and open works.
    browserAgentRuntime.beginTurn(sessionId, "local");
    const openedTabId = "123e4567-e89b-12d3-a456-426614174777";
    globalThis.__browserRpcScript = [capabilities, { id: openedTabId, url }];
    const result = await tabTool.execute("replay-open-2", { action: "open", url }, undefined, undefined, ctx);
    assert.equal(JSON.parse(result.content[0].text).id, openedTabId);
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

test("browserToolNamesForSnapshot exposes only the compact core tools plus browser_extra", () => {
  const baseSnapshot = {
    revision: 1,
    browserEnabled: true,
    automationEnabled: true,
    advancedEnabled: false,
    agentJavaScriptEnabled: false,
    sessionPermissions: {},
    generatedAt: 1,
  };
  assert.deepEqual(browserToolNamesForSnapshot(baseSnapshot), [
    "browser_tab",
    "browser_inspect",
    "browser_pointer",
    "browser_input",
    "browser_request_user_help",
    "browser_extra",
  ]);
  assert.deepEqual(
    browserToolNamesForSnapshot({
      ...baseSnapshot,
      advancedEnabled: true,
      agentJavaScriptEnabled: true,
      fullTrustEnabled: true,
    }),
    [
      "browser_tab",
      "browser_inspect",
      "browser_pointer",
      "browser_input",
      "browser_request_user_help",
      "browser_js",
      "browser_extra",
    ],
  );
});

test("browser_extra validates params, gates advanced/fullTrust subtools, and delegates execution", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const extraTool = tools.find((entry) => entry.name === "browser_extra");
  const ctx = newContext();

  await assert.rejects(
    () => extraTool.execute("extra-invalid", { tool: "device", params: { tabId } }, undefined, undefined, ctx),
    /INVALID_BROWSER_REQUEST: Invalid params for browser_extra tool "device".*Expected fields:/,
  );

  assert.match(extraTool.description, /network \(\{ action: 'summary'\|'list'\|'wait'\|'body'\|'replay'/);

  try {
    globalThis.__browserRpcScript = [
      { snapshot: { revision: 1, advancedEnabled: false }, lease: { id: "lease-extra", permission: "read" } },
    ];
    await assert.rejects(
      () =>
        extraTool.execute(
          "extra-adv-denied",
          { tool: "network", params: { action: "summary", tabId } },
          undefined,
          undefined,
          ctx,
        ),
      /CAPABILITY_DISABLED: browser_extra tool "network" requires Advanced Browser Mode/,
    );

    globalThis.__browserRpcScript = [
      {
        snapshot: { revision: 1, advancedEnabled: true, fullTrustEnabled: false },
        lease: { id: "lease-extra", permission: "advanced" },
      },
    ];
    await assert.rejects(
      () =>
        extraTool.execute(
          "extra-network-missing-action",
          { tool: "network", params: { tabId } },
          undefined,
          undefined,
          ctx,
        ),
      /INVALID_BROWSER_REQUEST: Invalid params for browser_extra tool "network".*action \(required: "summary"\|"list"\|"wait"\|"body"\|"replay"\)/,
    );

    globalThis.__browserRpcScript = [
      {
        snapshot: { revision: 1, advancedEnabled: true, fullTrustEnabled: false },
        lease: { id: "lease-extra", permission: "advanced" },
      },
    ];
    await assert.rejects(
      () =>
        extraTool.execute(
          "extra-cookies-denied",
          { tool: "set_cookies", params: { cookies: [{ name: "a", value: "b", url: "https://example.com" }] } },
          undefined,
          undefined,
          ctx,
        ),
      /CAPABILITY_DISABLED: browser_extra tool "set_cookies" requires local Full Trust mode/,
    );

    globalThis.__browserRpcScript = [
      { snapshot: { revision: 1 }, lease: { id: "lease-device", permission: "interact" } },
      { id: tabId, device: { mode: "desktop", width: 1280, height: 800, dpr: 1 } },
    ];
    const deviceResult = await extraTool.execute(
      "extra-device-ok",
      { tool: "device", params: { tabId, device: { mode: "desktop" } } },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(JSON.parse(deviceResult.content[0].text).device.mode, "desktop");
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

test("browser_inspect surfaces screenshotDimensions and browser_screenshot surfaces viewport CSS metrics", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const inspectTool = tools.find((entry) => entry.name === "browser_inspect");
  const screenshotTool = tools.find((entry) => entry.name === "browser_screenshot");
  const deviceTool = tools.find((entry) => entry.name === "browser_device");
  const ctx = newContext();
  const capabilities = { snapshot: { revision: 1 }, lease: { id: "lease-metrics", permission: "interact" } };
  const viewport = {
    innerWidth: 1280,
    innerHeight: 800,
    clientWidth: 1280,
    clientHeight: 800,
    scrollWidth: 1320,
    scrollHeight: 1600,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    horizontalOverflow: true,
  };

  try {
    globalThis.__browserRpcScript = [
      capabilities,
      {
        inspectionId: tabId,
        snapshotId: tabId,
        tabId,
        generation: 1,
        tabs: [],
        device: { mode: "desktop", width: 1280, height: 800, dpr: 1 },
        viewport,
        url: "http://localhost:5173/",
        title: "Vite Preview",
        loading: false,
        changed: true,
        screenshot: {
          tabId,
          mime: "image/png",
          base64: Buffer.from("png").toString("base64"),
          width: 1280,
          height: 800,
          mode: "viewport",
          generation: 1,
          untrustedWebContent: true,
        },
        truncated: { text: false, nodes: false, screenshot: false, tabs: false },
        untrustedWebContent: true,
      },
      capabilities,
      {
        tabId,
        mime: "image/png",
        base64: Buffer.from("png").toString("base64"),
        width: 1280,
        height: 800,
        mode: "viewport",
        generation: 1,
        viewport,
        untrustedWebContent: true,
      },
      capabilities,
      { id: tabId, device: { mode: "desktop", width: 1280, height: 800, dpr: 1 } },
    ];

    const inspected = await inspectTool.execute(
      "inspect-with-metrics",
      { tabId, screenshot: { enabled: true } },
      undefined,
      undefined,
      ctx,
    );
    const parsedInspect = JSON.parse(inspected.content[0].text);
    assert.deepEqual(parsedInspect.viewport, viewport);
    assert.deepEqual(parsedInspect.screenshotDimensions, { width: 1280, height: 800, mode: "viewport" });

    const shot = await screenshotTool.execute(
      "shot-with-metrics",
      { action: "capture", tabId },
      undefined,
      undefined,
      ctx,
    );
    assert.match(shot.content[0].text, /1280×800/);
    assert.match(shot.content[0].text, /viewport 1280×800 CSS px @ 1x/);
    assert.match(shot.content[0].text, /horizontal overflow scrollWidth=1320/);

    const deviceResult = await deviceTool.execute(
      "desktop-viewport",
      { tabId, device: { mode: "desktop", width: 1280, height: 800, dpr: 1 } },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(JSON.parse(deviceResult.content[0].text).device, {
      mode: "desktop",
      width: 1280,
      height: 800,
      dpr: 1,
    });
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

test("browser_inspect automatically retries once on generation-changed INSPECTION_STALE after navigation", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const inspectTool = tools.find((entry) => entry.name === "browser_inspect");
  const ctx = newContext();
  const capabilities = { snapshot: { revision: 1 }, lease: { id: "lease-stale-retry", permission: "read" } };
  const generationStale = new MainProcessRpcError({
    code: "INSPECTION_STALE",
    message: "Browser page changed during inspection",
    retryable: true,
    recovery: { retryable: true, reason: "stale-state", remediation: "wait-and-retry-once", retryAfterMs: 0 },
    details: { reason: "generation-changed" },
  });

  try {
    parentRpcCalls.length = 0;
    globalThis.__browserRpcScript = [
      capabilities,
      generationStale,
      {
        inspectionId: tabId,
        snapshotId: tabId,
        tabId,
        generation: 3,
        tabs: [],
        url: "http://localhost:5173/workspace",
        title: "Workspace",
        loading: false,
        changed: true,
        truncated: { text: false, nodes: false, screenshot: false, tabs: false },
        untrustedWebContent: true,
      },
    ];

    const inspected = await inspectTool.execute("inspect-after-nav", { tabId }, undefined, undefined, ctx);
    assert.equal(JSON.parse(inspected.content[0].text).url, "http://localhost:5173/workspace");
    assert.equal(parentRpcCalls.filter((call) => call.method === "browser.inspect").length, 2);
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

test("browser_pointer clickLocator requires text or selector and forwards locator parameters", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const pointerTool = tools.find((entry) => entry.name === "browser_pointer");
  const ctx = newContext();

  await assert.rejects(
    () => pointerTool.execute("locator-empty", { action: "clickLocator", tabId }, undefined, undefined, ctx),
    (error) => {
      assert.match(error.message, /^INVALID_BROWSER_REQUEST:/);
      assert.match(error.message, /clickLocator/);
      return true;
    },
  );

  try {
    parentRpcCalls.length = 0;
    globalThis.__browserRpcScript = [
      { snapshot: { revision: 1 }, lease: { id: "lease-locator", permission: "interact" } },
      { ok: true, action: "clicked", tabId, url: "http://localhost:8090/", generation: 1 },
    ];
    const result = await pointerTool.execute(
      "locator-ok",
      {
        action: "clickLocator",
        tabId,
        text: " 待铺床 ",
        exact: true,
        selector: ".chip",
        nearText: "房态",
        index: 1,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(JSON.parse(result.content[0].text).action, "clicked");
    const call = parentRpcCalls.find((entry) => entry.method === "browser.clickLocator");
    assert.ok(call);
    assert.equal(call.params.text, "待铺床");
    assert.equal(call.params.exact, true);
    assert.equal(call.params.selector, ".chip");
    assert.equal(call.params.nearText, "房态");
    assert.equal(call.params.index, 1);
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

test("browser_tab action=activate routes to browser.activateTab", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const tabTool = tools.find((entry) => entry.name === "browser_tab");
  const ctx = newContext();
  parentRpcCalls.length = 0;
  globalThis.__browserRpcScript = [
    { snapshot: { revision: 1 }, lease: { id: "lease-activate", permission: "read" } },
    { id: tabId, url: "http://localhost:8090/", title: "Active Tab", visible: true },
  ];

  try {
    const result = await tabTool.execute("tab-activate", { action: "activate", tabId }, undefined, undefined, ctx);
    assert.equal(JSON.parse(result.content[0].text).visible, true);
    const call = parentRpcCalls.find((entry) => entry.method === "browser.activateTab");
    assert.equal(call?.params.tabId, tabId);
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

test("browser_tab explains visible=false as normal background execution", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const tabTool = tools.find((entry) => entry.name === "browser_tab");
  const ctx = newContext();
  parentRpcCalls.length = 0;

  assert.match(
    tabTool.description,
    /visible only says whether the tab is currently shown in the desktop Browser panel/,
  );
  assert.match(tabTool.description, /false is normal for background tabs and is not a failure/);
  assert.match(tabTool.description, /pauses requestAnimationFrame/);
  assert.match(tabTool.parameters.properties.activate.description, /Best-effort/);

  globalThis.__browserRpcScript = [
    { snapshot: { revision: 1 }, lease: { id: "lease-bg-activate", permission: "read" } },
    { id: tabId, url: "https://www.baidu.com/", title: "百度一下", visible: false },
  ];
  try {
    const activated = await tabTool.execute(
      "tab-activate-bg",
      { action: "activate", tabId },
      undefined,
      undefined,
      ctx,
    );
    const activatedInfo = JSON.parse(activated.content[0].text);
    assert.equal(activatedInfo.visible, false);
    assert.match(activatedInfo.visibilityNote, /visible=false is normal for a background tab/);
    assert.match(activatedInfo.visibilityNote, /pauses requestAnimationFrame/);

    globalThis.__browserRpcScript = [
      { snapshot: { revision: 1 }, lease: { id: "lease-bg-open", permission: "read" } },
      { id: tabId, url: "https://www.baidu.com/", title: "百度一下", visible: false },
    ];
    const opened = await tabTool.execute(
      "tab-open-bg",
      { action: "open", url: "https://www.baidu.com/", activate: true },
      undefined,
      undefined,
      ctx,
    );
    const openedInfo = JSON.parse(opened.content[0].text);
    assert.equal(openedInfo.visible, false);
    assert.match(openedInfo.visibilityNote, /phone\/remote sessions have no desktop Browser panel/);
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

test("browser_extra downloads set_directory enforces write permission and allowedRoots before calling Main", async () => {
  const ctx = newContext();
  const readOnlyExtra = createBrowserToolDefinitions({
    cwd: root,
    allowedRoots: [root],
    canWriteFiles: () => false,
  }).find((entry) => entry.name === "browser_extra");
  await assert.rejects(
    () =>
      readOnlyExtra.execute(
        "dl-denied",
        { tool: "downloads", params: { action: "set_directory", directory: "manuals" } },
        undefined,
        undefined,
        ctx,
      ),
    /TOOL_PERMISSION_DENIED/,
  );

  const writableExtra = createBrowserToolDefinitions({
    cwd: root,
    allowedRoots: [root],
    canWriteFiles: () => true,
  }).find((entry) => entry.name === "browser_extra");
  await assert.rejects(
    () =>
      writableExtra.execute(
        "dl-escape",
        { tool: "downloads", params: { action: "set_directory", directory: "../outside" } },
        undefined,
        undefined,
        ctx,
      ),
    /TOOL_PERMISSION_DENIED: Download path is outside allowed project directories/,
  );

  parentRpcCalls.length = 0;
  globalThis.__browserRpcScript = [
    { snapshot: { revision: 1 }, lease: { id: "lease-dl", permission: "interact" } },
    { mode: "allow-to-directory", directory: path.resolve(root, "manuals") },
    { snapshot: { revision: 1 }, lease: { id: "lease-dl", permission: "interact" } },
    { ok: true },
  ];
  try {
    const setResult = await writableExtra.execute(
      "dl-set",
      { tool: "downloads", params: { action: "set_directory", directory: "manuals" } },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(JSON.parse(setResult.content[0].text), {
      mode: "allow-to-directory",
      directory: path.resolve(root, "manuals"),
      displayPath: "manuals",
    });
    const setCall = parentRpcCalls.find((entry) => entry.method === "browser.downloadSetDirectory");
    assert.equal(setCall?.params.directory, path.resolve(root, "manuals"));

    const clearResult = await writableExtra.execute(
      "dl-clear",
      { tool: "downloads", params: { action: "clear_directory" } },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(JSON.parse(clearResult.content[0].text), { ok: true });
    assert.ok(parentRpcCalls.some((entry) => entry.method === "browser.downloadClearDirectory"));
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

test("browser_pointer dragAt validates coordinates and routes to browser.dragAt", async () => {
  const pointerTool = createBrowserToolDefinitions({
    cwd: root,
    allowedRoots: [root],
    canWriteFiles: () => false,
  }).find((entry) => entry.name === "browser_pointer");
  const ctx = newContext();

  parentRpcCalls.length = 0;
  await assert.rejects(
    () => pointerTool.execute("drag-at-missing", { action: "dragAt", tabId, fromX: 20 }, undefined, undefined, ctx),
    (error) => {
      assert.match(error.message, /^INVALID_BROWSER_REQUEST:/);
      assert.match(error.message, /Missing required parameter\(s\) for action "dragAt": fromY, toX, toY/);
      return true;
    },
  );
  assert.equal(parentRpcCalls.length, 0);

  globalThis.__browserRpcScript = [
    { snapshot: { revision: 1 }, lease: { id: "lease-drag-at", permission: "interact" } },
    { ok: true },
  ];
  try {
    const result = await pointerTool.execute(
      "drag-at-ok",
      { action: "dragAt", tabId, fromX: 24, fromY: 36, toX: 240, toY: 180, steps: 6 },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(JSON.parse(result.content[0].text), { ok: true });
    const call = parentRpcCalls.find((entry) => entry.method === "browser.dragAt");
    assert.ok(call);
    assert.equal(call.params.tabId, tabId);
    assert.equal(call.params.fromX, 24);
    assert.equal(call.params.fromY, 36);
    assert.equal(call.params.toX, 240);
    assert.equal(call.params.toY, 180);
    assert.equal(call.params.steps, 6);
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

test("a stopped turn cancels the in-flight Browser action in Main and answers now", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const pointerTool = tools.find((entry) => entry.name === "browser_pointer");
  const ctx = newContext();
  const sessionId = ctx.sessionManager.getSessionId();

  parentRpcCalls.length = 0;
  // The click never returns: it stands in for a navigation that outlives the turn.
  const stuckClick = new Promise(() => {});
  globalThis.__browserRpcScript = [
    { snapshot: { revision: 1 }, lease: { id: "lease-cancel", permission: "interact" } },
    stuckClick,
    { cancelled: 1 },
  ];
  const controller = new AbortController();
  try {
    const pending = pointerTool.execute(
      "click-cancelled",
      { action: "click", tabId, ref: "e1", snapshotId: "9f1d", generation: 2 },
      controller.signal,
      undefined,
      ctx,
    );
    const rejected = assert.rejects(pending, (error) => {
      assert.match(error.message, /^ACTION_CANCELLED:/);
      return true;
    });
    controller.abort();
    await rejected;
    const cancelCall = parentRpcCalls.find((call) => call.method === "browser.cancelSessionActions");
    assert.ok(cancelCall, "the stop must reach the Main process");
    assert.equal(cancelCall.params.sessionId, sessionId);
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});

test("an already aborted signal fails the Browser call before it reaches Main", async () => {
  const tools = createBrowserToolDefinitions({ cwd: root, allowedRoots: [root], canWriteFiles: () => false });
  const pointerTool = tools.find((entry) => entry.name === "browser_pointer");
  const ctx = newContext();

  parentRpcCalls.length = 0;
  globalThis.__browserRpcScript = [];
  const controller = new AbortController();
  controller.abort();
  try {
    await assert.rejects(
      pointerTool.execute(
        "click-pre-aborted",
        { action: "click", tabId, ref: "e1", snapshotId: "9f1d", generation: 2 },
        controller.signal,
        undefined,
        ctx,
      ),
      (error) => {
        assert.match(error.message, /^ACTION_CANCELLED: Browser action was cancelled before it started/);
        return true;
      },
    );
    assert.equal(parentRpcCalls.length, 0, "a cancelled call never reaches the Main process");
  } finally {
    globalThis.__browserRpcScript = undefined;
  }
});
