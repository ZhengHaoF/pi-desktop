import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { importTestBundle } from "#test-bundle";
import { createDeferred } from "#test-timing";
import { createDefaultBrowserSettings } from "./browser-settings.ts";

const { BrowserTabManager } = await importTestBundle("browser-tab-input", {
  packages: "external",
  entryPoints: ["src/main/browser/browser-tab-manager.ts"],
  plugins: [
    {
      name: "mock-electron",
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "mock-electron" }));
        build.onLoad({ filter: /.*/, namespace: "mock-electron" }, () => ({
          contents: "export class WebContentsView {}; export const nativeImage = {};",
        }));
      },
    },
  ],
});

function fixture({ windowAvailable = true } = {}) {
  const contents = new EventEmitter();
  const debuggerApi = new EventEmitter();
  Object.assign(debuggerApi, {
    isAttached: () => false,
    attach: () => {
      throw new Error("Debugger unavailable");
    },
  });
  let destroyed = false;
  const frame = {
    url: "about:blank",
    frames: [],
    async executeJavaScript() {
      return { text: "Name", nodes: [{ ref: "e0", role: "textbox", name: "Name" }] };
    },
  };
  const waiting = createDeferred();
  Object.assign(contents, {
    debugger: debuggerApi,
    mainFrame: frame,
    getURL: () => "about:blank",
    isDestroyed: () => destroyed,
    close: () => {
      destroyed = true;
    },
    setWindowOpenHandler() {},
    setUserAgent() {},
    invalidate() {},
    async executeJavaScriptInIsolatedWorld() {
      waiting.resolve();
      return false;
    },
  });
  const view = {
    webContents: contents,
    bounds: { x: 0, y: 0, width: 0, height: 0 },
    setVisible() {},
    setBounds(bounds) {
      this.bounds = bounds;
    },
    getBounds() {
      return this.bounds;
    },
  };
  const win = {
    isDestroyed: () => false,
    isFocused: () => true,
    getContentBounds: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const settings = createDefaultBrowserSettings();
  settings.advancedBrowserMode.enabled = false;
  const session = { getUserAgent: () => "Fixture", setUserAgent() {} };
  const manager = new BrowserTabManager({
    getWindow: () => (windowAvailable ? win : null),
    getSettings: () => settings,
    getAdvancedRuntimePolicy: () => ({ enabled: false }),
    profiles: { get: () => ({ id: "temporary", mode: "temporary" }), getSession: () => session },
    createView: () => view,
    networkBodyRoot: "unused-test-directory",
    emit() {},
  });
  return { manager, contents, debuggerApi, frame, waiting, view, settings };
}

test("inspect clamps compact maxTextChars to the operational minimum", async (t) => {
  const { manager, frame } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });
  frame.executeJavaScript = async () => ({
    text: "x".repeat(300),
    nodes: [{ ref: "e0", role: "textbox", name: "Search" }],
  });

  const result = await manager.inspect("owner", { tabId: tab.id, maxTextChars: 200 });

  assert.equal(result.snapshot.text.length, 250);
});

test("read clamps compact maxChars to the operational minimum", async (t) => {
  const { manager, contents } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });
  contents.executeJavaScript = async () => ({ content: "x".repeat(600), truncated: true });

  const result = await manager.read(tab.id, "owner", { mode: "article", maxChars: 400 });

  assert.equal(result.content.length, 500);
  assert.equal(result.truncated, true);
});

test("failed debugger attachment during typing does not suppress the next local user takeover", async (t) => {
  const { manager, frame, waiting, contents } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });
  const snapshot = await manager.snapshot(tab.id, "owner");
  frame.executeJavaScript = async () => ({ x: 10, y: 20 });
  await assert.rejects(
    manager.type(tab.id, "owner", "e0", snapshot.snapshotId, snapshot.generation, "x"),
    (error) => error.code === "TAB_CRASHED" && error.cause?.message === "Debugger unavailable",
  );
  const next = manager.wait(tab.id, "owner", { condition: "text", value: "absent", timeoutMs: 500 });
  const cancelled = assert.rejects(next, (error) => error.code === "USER_TOOK_CONTROL");
  await waiting.promise;
  contents.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", key: "x" });
  await cancelled;
  assert.equal(manager.list()[0].control, "user");
});

test("a stopped session cancels only its own in-flight Browser actions", async (t) => {
  const { manager, waiting } = fixture();
  t.after(() => manager.dispose());
  const mine = await manager.create({ ownerSessionId: "owner", activate: false });
  const other = await manager.create({ ownerSessionId: "other-session", activate: false });

  // Both waits would keep polling for a minute: only cancellation can end them.
  const minePending = manager.wait(mine.id, "owner", { condition: "text", value: "absent", timeoutMs: 60_000 });
  const cancelled = assert.rejects(minePending, (error) => error.code === "ACTION_CANCELLED");
  await waiting.promise;
  const otherPending = manager.wait(other.id, "other-session", {
    condition: "text",
    value: "absent",
    timeoutMs: 60_000,
  });
  const otherRejected = assert.rejects(otherPending, (error) => error.code === "ACTION_CANCELLED");
  await waiting.promise;

  assert.equal(manager.cancelSessionActions("owner"), 1);
  await cancelled;

  // The other conversation keeps its action; nothing was cancelled for it yet.
  assert.equal(manager.cancelSessionActions("other-session"), 1);
  await otherRejected;
  assert.equal(manager.cancelSessionActions("owner"), 0, "a settled action is not cancelled twice");
});

test("unchanged delta inspect returns the current snapshot id for existing refs", async (t) => {
  const { manager, frame } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });
  frame.executeJavaScript = async () => ({
    text: "Search page",
    nodes: [{ ref: "e0", role: "textbox", name: "Search" }],
  });

  const first = await manager.inspect("owner", { tabId: tab.id });
  const second = await manager.inspect("owner", { tabId: tab.id, sinceInspectionId: first.inspectionId });

  assert.equal(second.changed, false);
  assert.equal(typeof second.snapshotId, "string");
  assert.notEqual(second.snapshotId, first.snapshotId);
  assert.equal(second.snapshot, undefined);

  frame.executeJavaScript = async () => ({ x: 10, y: 20, actionable: true });
  await manager.wait(tab.id, "owner", {
    condition: "actionable",
    ref: "e0",
    snapshotId: second.snapshotId,
    generation: second.generation,
    timeoutMs: 500,
  });
});

test("delta inspect keeps stable refs compact and returns the current snapshot id", async (t) => {
  const { manager, frame } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });
  frame.executeJavaScript = async () => ({
    text: "Search page",
    nodes: [{ ref: "e0", role: "textbox", name: "Search", value: "" }],
  });
  const first = await manager.inspect("owner", { tabId: tab.id });

  frame.executeJavaScript = async () => ({
    text: "Search page",
    nodes: [{ ref: "e0", role: "textbox", name: "Search", value: "1001" }],
  });
  const second = await manager.inspect("owner", { tabId: tab.id, sinceInspectionId: first.inspectionId });

  assert.equal(second.changed, true);
  assert.equal(typeof second.snapshotId, "string");
  assert.equal(second.snapshot, undefined);
  assert.ok(second.delta);
  assert.deepEqual(
    second.delta.changed.map((node) => node.ref),
    ["e0"],
  );
});

test("delta inspect returns a full snapshot when dialog changes shift ref numbers", async (t) => {
  const { manager, frame } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });
  frame.executeJavaScript = async () => ({
    text: "Search page",
    nodes: [{ ref: "e0", role: "textbox", name: "Search" }],
  });
  const first = await manager.inspect("owner", { tabId: tab.id });

  frame.executeJavaScript = async () => ({
    text: "Dialog open",
    nodes: [
      { ref: "e0", role: "dialog", name: "Prompt" },
      { ref: "e1", role: "textbox", name: "Search" },
    ],
  });
  const second = await manager.inspect("owner", { tabId: tab.id, sinceInspectionId: first.inspectionId });

  assert.equal(second.changed, true);
  assert.equal(typeof second.snapshotId, "string");
  assert.ok(second.snapshot);
  assert.equal(second.snapshot.snapshotId, second.snapshotId);
  assert.equal(second.snapshot.nodes.find((node) => node.name === "Search")?.ref, "e1");
});

test("creating a tab without a live window releases CDP listeners and closes its unowned view", async (t) => {
  const { manager, contents, debuggerApi } = fixture({ windowAvailable: false });
  t.after(() => manager.dispose());
  await assert.rejects(manager.create({ ownerSessionId: "owner" }), (error) => error.code === "BROWSER_DISABLED");
  assert.equal(contents.isDestroyed(), true);
  assert.deepEqual(manager.list(), []);
  assert.equal(debuggerApi.listenerCount("message"), 0);
  assert.equal(debuggerApi.listenerCount("detach"), 0);
});

test("renderer tab access allows owned and shared tabs but rejects another session's tab", async (t) => {
  const { manager } = fixture();
  t.after(() => manager.dispose());
  const owned = await manager.create({ ownerSessionId: "session-a", activate: false });
  const shared = await manager.create({ ownerSessionId: null, activate: false });
  assert.doesNotThrow(() => manager.assertUserTabAccess(owned.id, "session-a"));
  assert.doesNotThrow(() => manager.assertUserTabAccess(owned.id, null));
  assert.doesNotThrow(() => manager.assertUserTabAccess(shared.id, "session-b"));
  assert.throws(
    () => manager.assertUserTabAccess(owned.id, "session-b"),
    (error) => error.code === "TAB_NOT_OWNED",
  );
});

test("surface requests for another session's tab are ignored", async (t) => {
  const { manager } = fixture();
  t.after(() => manager.dispose());
  const foreign = await manager.create({ ownerSessionId: "session-a", activate: false });
  manager.setSurfaceVisible({ tabId: foreign.id, visible: true }, "session-b");
  assert.equal(manager.isSurfaceVisible(), false);
  assert.notEqual(manager.getActiveTabId(), foreign.id);
  manager.setSurfaceVisible({ tabId: foreign.id, visible: true }, "session-a");
  assert.equal(manager.isSurfaceVisible(), true);
  assert.equal(manager.getActiveTabId(), foreign.id);
});

test("hidden tabs retain a usable capture size when renderer bounds collapse to 1x1", async (t) => {
  const { manager, view } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });
  assert.deepEqual(view.getBounds(), { x: 0, y: 0, width: 800, height: 600 });

  manager.setBounds({ tabId: tab.id, rect: { x: 0, y: 0, width: 800, height: 600 } });
  manager.setBounds({ tabId: tab.id, rect: { x: 0, y: 0, width: 1, height: 1 } });
  manager.setSurfaceVisible({ tabId: tab.id, visible: true }, "owner");
  assert.deepEqual(view.getBounds(), { x: 0, y: 0, width: 1, height: 1 });

  manager.setSurfaceVisible({ tabId: tab.id, visible: false }, "owner");
  assert.deepEqual(view.getBounds(), { x: 0, y: 0, width: 800, height: 600 });
});

test("hiding the panel to switch conversations keeps every Browser tab alive", async (t) => {
  const { manager, view } = fixture();
  t.after(() => manager.dispose());
  const first = await manager.create({ ownerSessionId: "session-a", activate: false });
  const second = await manager.create({ ownerSessionId: "session-b", activate: false });
  manager.setSurfaceVisible({ tabId: first.id, visible: true }, "session-a");

  // Switching conversation auto-closes the panel, and the dock's teardown calls
  // this exact shape. It must only hide the native surface: the tabs of both
  // conversations keep running, keep their owner and keep their page.
  manager.setSurfaceVisible({ visible: false });
  assert.deepEqual(
    manager.list().map(({ id, ownerSessionId, visible }) => ({ id, ownerSessionId, visible })),
    [
      { id: first.id, ownerSessionId: "session-a", visible: false },
      { id: second.id, ownerSessionId: "session-b", visible: false },
    ],
  );
  assert.equal(view.webContents.isDestroyed(), false, "hiding a surface must not destroy the page");

  // Coming back re-presents the same tab; no new tab, no reload.
  manager.setSurfaceVisible({ tabId: first.id, visible: true }, "session-a");
  assert.equal(manager.list().find(({ id }) => id === first.id)?.visible, true);
  assert.equal(manager.list().length, 2);
});

test("another session's Agent activation cannot present a tab over this conversation's surface", async (t) => {
  const { manager } = fixture();
  t.after(() => manager.dispose());
  const presented = await manager.create({ ownerSessionId: "session-a", activate: false });
  manager.setSurfaceVisible({ tabId: presented.id, visible: true }, "session-a");
  assert.equal(manager.list().find((tab) => tab.id === presented.id)?.visible, true);
  // Agent tab creation activates the new tab globally, but session A's panel is
  // the one presenting the surface, so session B must stay hidden.
  const foreign = await manager.create({ ownerSessionId: "session-b", activate: true });
  assert.equal(manager.getActiveTabId(), foreign.id);
  assert.equal(manager.list().find((tab) => tab.id === foreign.id)?.visible, false);
  assert.equal(manager.list().find((tab) => tab.id === presented.id)?.visible, false);
  manager.setSurfaceVisible({ tabId: foreign.id, visible: true }, "session-b");
  assert.equal(manager.list().find((tab) => tab.id === foreign.id)?.visible, true);
});

test("restored tabs whose owner session no longer exists become shared tabs", async (t) => {
  const { manager } = fixture();
  t.after(() => manager.dispose());
  const orphan = await manager.create({ ownerSessionId: "session-gone", activate: false });
  const kept = await manager.create({ ownerSessionId: "session-alive", activate: false });
  manager.adoptOrphanTabs([orphan.id, kept.id], new Set(["session-alive"]));
  assert.equal(manager.list().find((tab) => tab.id === orphan.id)?.ownerSessionId, null);
  assert.equal(manager.list().find((tab) => tab.id === kept.id)?.ownerSessionId, "session-alive");
});

test("deleting a session closes its tabs and hides the surface it was presenting", async (t) => {
  const { manager } = fixture();
  t.after(() => manager.dispose());
  const owned = await manager.create({ ownerSessionId: "session-a", activate: false });
  const shared = await manager.create({ ownerSessionId: null, activate: false });
  manager.setSurfaceVisible({ tabId: owned.id, visible: true }, "session-a");
  assert.equal(manager.isSurfaceVisible(), true);
  manager.closeSessionTabs("session-a");
  assert.deepEqual(
    manager.list().map((tab) => ({ id: tab.id, ownerSessionId: tab.ownerSessionId })),
    [{ id: shared.id, ownerSessionId: null }],
  );
  assert.equal(manager.isSurfaceVisible(), false);
  assert.equal(manager.getActiveTabId(), shared.id);
});

test("missing-tab errors point at browser_tab open only when the session owns no tabs", async (t) => {
  const { manager } = fixture();
  t.after(() => manager.dispose());
  const foreignTabId = "123e4567-e89b-12d3-a456-426614174099";

  // The open failed and left no tab: navigate must say there is nothing to
  // retry against instead of implying the tabId was merely wrong.
  await assert.rejects(manager.navigate(foreignTabId, "example.test/page", "agent-session"), (error) => {
    assert.equal(error.code, "TAB_NOT_FOUND");
    assert.equal(error.recovery.remediation, "list-owned-tabs");
    assert.match(error.message, /No Browser tab exists for this session; call browser_tab open first/);
    return true;
  });

  await assert.rejects(manager.inspect("agent-session", {}), (error) => {
    assert.equal(error.code, "TAB_NOT_FOUND");
    assert.match(error.message, /No Browser tab exists for this session; call browser_tab open first/);
    return true;
  });

  // Once the session owns a tab, an unknown tabId keeps the generic message;
  // another session's tab still reports TAB_NOT_OWNED.
  const owned = await manager.create({ ownerSessionId: "agent-session", activate: false });
  await assert.rejects(manager.navigate(foreignTabId, "example.test/page", "agent-session"), (error) => {
    assert.equal(error.code, "TAB_NOT_FOUND");
    assert.equal(error.message, "Browser tab was not found");
    return true;
  });
  await assert.rejects(manager.navigate(owned.id, "example.test/page", "other-session"), (error) => {
    assert.equal(error.code, "TAB_NOT_OWNED");
    return true;
  });
});

test("agent tab list includes shared user tabs but not another session's tabs", async (t) => {
  const { manager } = fixture();
  t.after(() => manager.dispose());
  const ownedA = await manager.create({ ownerSessionId: "session-a", activate: false });
  const shared = await manager.create({ ownerSessionId: null, activate: false });
  const foreign = await manager.create({ ownerSessionId: "session-b", activate: false });

  assert.deepEqual(
    manager
      .list("session-a")
      .map((tab) => tab.id)
      .sort(),
    [ownedA.id, shared.id].sort(),
  );
  assert.deepEqual(
    manager
      .list("session-b")
      .map((tab) => tab.id)
      .sort(),
    [foreign.id, shared.id].sort(),
  );
  assert.equal(manager.list().length, 3);
});

test("agent commands can inspect a shared user tab but cannot close it", async (t) => {
  const { manager, contents } = fixture();
  t.after(() => manager.dispose());
  const shared = await manager.create({ ownerSessionId: null, activate: false });
  const foreign = await manager.create({ ownerSessionId: "session-x", activate: false });
  contents.executeJavaScript = async () => ({ content: "Shared page", truncated: false });

  const inspected = await manager.inspect("session-c", { tabId: shared.id });
  assert.equal(inspected.tabId, shared.id);
  const snapshot = await manager.snapshot(shared.id, "session-c");
  assert.equal(snapshot.tabId, shared.id);
  const read = await manager.read(shared.id, "session-c", { mode: "article" });
  assert.equal(read.content, "Shared page");
  // With no explicit tabId, the single accessible (shared) tab resolves.
  const implicit = await manager.inspect("session-c", {});
  assert.equal(implicit.tabId, shared.id);

  await assert.rejects(manager.inspect("session-c", { tabId: foreign.id }), (error) => {
    assert.equal(error.code, "TAB_NOT_OWNED");
    return true;
  });
  // Closing stays owner-only: an agent must not discard the user's own tab.
  assert.throws(
    () => manager.close(shared.id, "session-c"),
    (error) => error.code === "TAB_NOT_OWNED",
  );
  manager.close(shared.id);
  assert.ok(!manager.list().some((tab) => tab.id === shared.id));
});

test("inspect attaches live read-only viewport metrics when available", async (t) => {
  const { manager, contents, frame } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });
  frame.executeJavaScript = async () => ({
    text: "Responsive page",
    nodes: [{ ref: "e0", role: "button", name: "Menu" }],
  });
  contents.executeJavaScriptInIsolatedWorld = async () => ({
    innerWidth: 390,
    innerHeight: 844,
    clientWidth: 390,
    clientHeight: 844,
    scrollWidth: 430,
    scrollHeight: 1200,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 3,
  });

  const result = await manager.inspect("owner", { tabId: tab.id });
  assert.deepEqual(result.viewport, {
    innerWidth: 390,
    innerHeight: 844,
    clientWidth: 390,
    clientHeight: 844,
    scrollWidth: 430,
    scrollHeight: 1200,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 3,
    horizontalOverflow: true,
  });
});

test("inspect rides out two post-navigation in-page generation changes and succeeds on the third attempt", async (t) => {
  const { manager, contents, frame } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });
  let snapshotCalls = 0;
  frame.executeJavaScript = async () => {
    snapshotCalls += 1;
    if (snapshotCalls <= 2) {
      contents.emit("did-navigate-in-page", {}, `http://localhost:5173/#/route-${snapshotCalls}`, true);
    }
    return {
      text: `Route ${snapshotCalls}`,
      nodes: [{ ref: "e0", role: "button", name: "Continue" }],
    };
  };

  const result = await manager.inspect("owner", { tabId: tab.id });
  assert.equal(snapshotCalls, 3);
  assert.equal(result.snapshot.text, "Route 3");
});

test("clickLocator dispatches synthetic mouse click when matched and fails with ELEMENT_NOT_ACTIONABLE when missing", async (t) => {
  const { manager, contents, debuggerApi, frame } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });

  frame.executeJavaScript = async () => ({ found: false, matchCount: 0 });
  await assert.rejects(
    () => manager.clickLocator(tab.id, "owner", { text: "Missing chip" }),
    (error) => error.code === "ELEMENT_NOT_ACTIONABLE" && error.details?.reason === "not-found",
  );

  const sentEvents = [];
  contents.focus = () => {};
  contents.sendInputEvent = () => {};
  debuggerApi.isAttached = () => true;
  debuggerApi.detach = () => {};
  debuggerApi.sendCommand = async (method, params) => {
    if (method === "Input.dispatchMouseEvent") sentEvents.push(params);
    return {};
  };
  frame.executeJavaScript = async () => ({
    found: true,
    matchCount: 1,
    x: 120,
    y: 240,
    actionable: true,
    label: "待铺床",
  });
  const clicked = await manager.clickLocator(tab.id, "owner", { text: "待铺床" });
  assert.equal(clicked.action, "clicked");
  assert.ok(sentEvents.some((e) => e.type === "mousePressed" && e.x === 120 && e.y === 240));
  assert.ok(sentEvents.some((e) => e.type === "mouseReleased" && e.x === 120 && e.y === 240));
});

test("pure background mode hosts hidden tabs in backgroundHostWindow, executes input without stealing focus, and migrates on activateOwnedTab", async (t) => {
  const events = [];
  const mainViews = new Set();
  const bgViews = new Set();
  let bgDestroyed = false;
  let bgContentSize = { width: 1280, height: 800 };
  const bgHost = {
    isDestroyed: () => bgDestroyed,
    destroy: () => {
      bgDestroyed = true;
    },
    once() {},
    getContentBounds: () => ({ x: 0, y: 0, ...bgContentSize }),
    setContentSize: (width, height) => {
      bgContentSize = { width, height };
    },
    contentView: {
      addChildView(v) {
        bgViews.add(v);
      },
      removeChildView(v) {
        bgViews.delete(v);
      },
    },
  };
  const mainWin = {
    isDestroyed: () => false,
    isFocused: () => true,
    getContentBounds: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
    contentView: {
      addChildView(v) {
        mainViews.add(v);
      },
      removeChildView(v) {
        mainViews.delete(v);
      },
    },
  };

  function makeView(tabContents) {
    return {
      webContents: tabContents,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      visibleFlag: false,
      setVisible(v) {
        this.visibleFlag = v;
      },
      setBounds(bounds) {
        this.bounds = bounds;
      },
      getBounds() {
        return this.bounds;
      },
    };
  }

  const settings = createDefaultBrowserSettings();
  settings.advancedBrowserMode.enabled = false;
  assert.equal(settings.panel.openOnAgentUse, false);

  const createdContents = [];
  const tabManager = new BrowserTabManager({
    getWindow: () => mainWin,
    createBackgroundHostWindow: () => bgHost,
    getSettings: () => settings,
    getAdvancedRuntimePolicy: () => ({ enabled: false }),
    profiles: {
      get: () => ({ id: "temporary", mode: "temporary" }),
      getSession: () => ({ getUserAgent: () => "F", setUserAgent() {} }),
    },
    createView: () => {
      const f = fixture();
      createdContents.push(f);
      return makeView(f.contents);
    },
    networkBodyRoot: "unused-test-directory",
    emit(event) {
      events.push(event);
    },
  });
  t.after(() => tabManager.dispose());

  const foreground = await tabManager.create({ ownerSessionId: "owner", activate: true });
  tabManager.setSurfaceVisible({ tabId: foreground.id, visible: true }, "owner");
  const background = await tabManager.create({ ownerSessionId: "owner" });

  assert.equal(tabManager.getActiveTabId(), foreground.id);
  assert.equal(tabManager.list("owner").find((entry) => entry.id === background.id)?.visible, false);

  const bgItem = createdContents[1];
  const fgItem = createdContents[0];
  assert.ok(bgViews.has(bgItem.view) || bgViews.size === 1);
  assert.equal(mainViews.size, 1);

  let focused = 0;
  bgItem.contents.focus = () => {
    focused += 1;
  };
  bgItem.contents.sendInputEvent = () => {
    throw new Error("should not call native sendInputEvent in background");
  };
  bgItem.debuggerApi.isAttached = () => true;
  bgItem.debuggerApi.detach = () => {};
  const cdpCalls = [];
  bgItem.debuggerApi.sendCommand = async (method, params) => {
    cdpCalls.push({ method, params });
    return {};
  };
  bgItem.frame.executeJavaScript = async () => ({
    found: true,
    matchCount: 1,
    x: 50,
    y: 60,
    actionable: true,
    label: "Go",
  });

  await tabManager.clickLocator(background.id, "owner", { text: "Go" });
  await tabManager.press(background.id, "owner", "Tab", []);
  await tabManager.scroll(background.id, "owner", { deltaY: 120 });

  assert.equal(focused, 0);
  assert.equal(tabManager.getActiveTabId(), foreground.id);
  assert.equal(tabManager.list("owner").find((entry) => entry.id === background.id)?.visible, false);
  assert.ok(cdpCalls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Tab"));
  assert.ok(cdpCalls.some((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseWheel"));
  assert.equal(bgViews.size, 1);

  // Explicit activateOwnedTab migrates the view back to mainWindow and emits tab-activated.
  const activated = tabManager.activateOwnedTab(background.id, "owner");
  assert.equal(activated.visible, true);
  assert.equal(tabManager.getActiveTabId(), background.id);
  assert.ok(events.some((event) => event.type === "tab-activated" && event.tab.id === background.id));
  assert.equal(bgViews.size, 1); // foreground moved into background host

  // When openOnAgentUse is enabled, input auto-activates a hidden tab.
  settings.panel.openOnAgentUse = true;
  fgItem.contents.focus = () => {};
  fgItem.contents.sendInputEvent = () => {};
  fgItem.debuggerApi.isAttached = () => true;
  fgItem.debuggerApi.detach = () => {};
  fgItem.debuggerApi.sendCommand = async () => ({});
  fgItem.frame.executeJavaScript = async () => ({
    found: true,
    matchCount: 1,
    x: 40,
    y: 50,
    actionable: true,
    label: "Fg",
  });
  await tabManager.clickLocator(foreground.id, "owner", { text: "Fg" });
  assert.equal(tabManager.getActiveTabId(), foreground.id);
  assert.equal(tabManager.list("owner").find((entry) => entry.id === foreground.id)?.visible, true);

  tabManager.dispose();
  assert.equal(bgDestroyed, true);
});

test("hidden or minimized main window falls back to background host content bounds instead of 1x1", async (t) => {
  const { contents, view } = fixture();
  const bgHost = {
    isDestroyed: () => false,
    destroy() {},
    once() {},
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    setContentSize() {},
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const minimizedMainWin = {
    isDestroyed: () => false,
    isFocused: () => false,
    getContentBounds: () => ({ x: -32000, y: -32000, width: 0, height: 0 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const settings = createDefaultBrowserSettings();
  settings.advancedBrowserMode.enabled = false;
  const manager = new BrowserTabManager({
    getWindow: () => minimizedMainWin,
    createBackgroundHostWindow: () => bgHost,
    getSettings: () => settings,
    getAdvancedRuntimePolicy: () => ({ enabled: false }),
    profiles: {
      get: () => ({ id: "temporary", mode: "temporary" }),
      getSession: () => ({ getUserAgent: () => "F", setUserAgent() {} }),
    },
    createView: () => view,
    networkBodyRoot: "unused-test-directory",
    emit() {},
  });
  t.after(() => manager.dispose());

  const tab = await manager.create({ ownerSessionId: "owner" });
  assert.deepEqual(view.getBounds(), { x: 0, y: 0, width: 1280, height: 800 });

  // Collapsed bounds update while hidden in background host still retains usable bounds.
  manager.setBounds({ tabId: tab.id, rect: { x: 0, y: 0, width: 1, height: 1 } }, "owner");
  assert.deepEqual(view.getBounds(), { x: 0, y: 0, width: 1280, height: 800 });
  void contents;
});

test("click rejects with STALE_ELEMENT_REF when viewport dimensions change after snapshot", async (t) => {
  const { manager, contents, frame } = fixture();
  t.after(() => manager.dispose());
  const tab = await manager.create({ ownerSessionId: "owner", activate: false });

  let viewport = { innerWidth: 400, innerHeight: 800 };
  contents.executeJavaScriptInIsolatedWorld = async (_worldId, scripts) => {
    const code = scripts?.[0]?.code ?? "";
    if (code.includes("innerWidth")) {
      return {
        innerWidth: viewport.innerWidth,
        innerHeight: viewport.innerHeight,
        clientWidth: viewport.innerWidth,
        clientHeight: viewport.innerHeight,
        scrollWidth: viewport.innerWidth,
        scrollHeight: viewport.innerHeight,
        scrollX: 0,
        scrollY: 0,
        devicePixelRatio: 1,
      };
    }
    return false;
  };
  frame.executeJavaScript = async () => ({
    text: "Toggle",
    nodes: [{ ref: "e0", role: "switch", name: "Enable" }],
    viewport: { width: 400, height: 800 },
  });

  const inspected = await manager.inspect("owner", { tabId: tab.id });
  viewport = { innerWidth: 767, innerHeight: 849 };

  await assert.rejects(
    manager.click(tab.id, "owner", "e0", inspected.snapshot.snapshotId, inspected.snapshot.generation),
    (error) =>
      error.code === "STALE_ELEMENT_REF" &&
      error.retryable === true &&
      error.recovery?.remediation === "refresh-inspection" &&
      error.details?.reason === "viewport-changed",
  );
});

test("setPresentation moves the active view between main and detached host windows and isolates host calls", async (t) => {
  const mainChildren = [];
  const detachedChildren = [];
  const contents = new EventEmitter();
  Object.assign(contents, {
    debugger: Object.assign(new EventEmitter(), {
      isAttached: () => false,
      attach() {
        throw new Error("Debugger unavailable");
      },
    }),
    mainFrame: {
      url: "about:blank",
      frames: [],
      async executeJavaScript() {
        return { text: "", nodes: [] };
      },
    },
    getURL: () => "about:blank",
    isDestroyed: () => false,
    close() {},
    setWindowOpenHandler() {},
    setUserAgent() {},
    invalidate() {},
    async executeJavaScriptInIsolatedWorld() {
      return false;
    },
  });
  const view = {
    webContents: contents,
    bounds: { x: 0, y: 0, width: 0, height: 0 },
    visible: false,
    setVisible(v) {
      this.visible = v;
    },
    setBounds(b) {
      this.bounds = b;
    },
    getBounds() {
      return this.bounds;
    },
  };
  const makeWin = (list, width, height) => ({
    isDestroyed: () => false,
    isFocused: () => true,
    getContentBounds: () => ({ x: 0, y: 0, width, height }),
    contentView: {
      addChildView(child) {
        if (!list.includes(child)) list.push(child);
      },
      removeChildView(child) {
        const idx = list.indexOf(child);
        if (idx >= 0) list.splice(idx, 1);
      },
    },
  });
  const mainWin = makeWin(mainChildren, 1000, 800);
  const detachedWin = makeWin(detachedChildren, 900, 700);
  const settings = createDefaultBrowserSettings();
  settings.advancedBrowserMode.enabled = false;
  const manager = new BrowserTabManager({
    getWindow: () => mainWin,
    getDetachedWindow: () => detachedWin,
    getSettings: () => settings,
    getAdvancedRuntimePolicy: () => ({ enabled: false }),
    profiles: {
      get: () => ({ id: "temporary", mode: "temporary" }),
      getSession: () => ({ getUserAgent: () => "F", setUserAgent() {} }),
    },
    createView: () => view,
    networkBodyRoot: "unused-test-directory",
    emit() {},
  });
  t.after(() => manager.dispose());

  const tab = await manager.create({ ownerSessionId: "session-a", activate: true });
  manager.setSurfaceVisible({ tabId: tab.id, visible: true, host: "sidebar" }, "session-a");
  assert.equal(mainChildren.includes(view), true);
  assert.equal(detachedChildren.includes(view), false);

  manager.setPresentation("window");
  assert.equal(mainChildren.includes(view), false);
  assert.equal(detachedChildren.includes(view), true);
  assert.equal(view.visible, true);

  // Stale sidebar cleanup must not hide the detached window view.
  manager.setSurfaceVisible({ visible: false, host: "sidebar" }, "session-a");
  assert.equal(detachedChildren.includes(view), true);
  assert.equal(manager.isSurfaceVisible(), true);

  // Minimizing the main window must not hide the detached window view.
  manager.setWindowVisible(false);
  assert.equal(detachedChildren.includes(view), true);
  assert.equal(manager.isSurfaceVisible(), true);

  // Bounds from the detached window clamp to detachedWin, not mainWin.
  manager.setBounds({ tabId: tab.id, rect: { x: 0, y: 60, width: 900, height: 640 }, host: "window" }, null);
  assert.deepEqual(view.bounds, { x: 0, y: 60, width: 900, height: 640 });

  // Docking back detaches from detachedWin immediately so closing it won't destroy the view.
  manager.setPresentation("sidebar");
  assert.equal(detachedChildren.includes(view), false);
  assert.equal(manager.isSurfaceVisible(), false);
});

function installCursorOverlayMock(contents, debuggerApi, { scriptSucceeds = true } = {}) {
  const commands = [];
  const events = [];
  const captureSawHidden = [];
  const state = { mounted: false, hidden: false };

  contents.executeJavaScriptInIsolatedWorld = async (_worldId, scripts) => {
    const code = scripts[0].code;
    if (code.includes('const HOST_ID = "pi-browser-cursor-overlay";')) {
      const match = code.match(/const cmd = (\{.*\});/);
      assert.ok(match, "cursor script must embed JSON command");
      const command = JSON.parse(match[1]);
      commands.push(command);
      if (!scriptSucceeds) return false;
      if (command.type === "visibility") {
        if (!state.mounted) return false;
        state.hidden = command.hidden;
        events.push(command.hidden ? "cursor-hide" : "cursor-show");
        return true;
      }
      if (command.type === "remove") {
        state.mounted = false;
        state.hidden = false;
        return true;
      }
      state.mounted = true;
      return true;
    }
    if (code.includes("innerWidth") && code.includes("innerHeight")) {
      return {
        width: 800,
        height: 600,
        innerWidth: 800,
        innerHeight: 600,
        clientWidth: 800,
        clientHeight: 600,
        scrollWidth: 800,
        scrollHeight: 600,
        scrollX: 0,
        scrollY: 0,
        devicePixelRatio: 1,
      };
    }
    return false;
  };
  contents.focus = () => {};
  contents.sendInputEvent = (event) => {
    events.push(event.type === "mouseWheel" ? "input-wheel" : `input-${event.type}`);
  };
  contents.capturePage = async () => {
    events.push("capture");
    captureSawHidden.push(state.hidden);
    return {
      isEmpty: () => false,
      getSize: () => ({ width: 800, height: 600 }),
      toPNG: () => Buffer.from([137, 80, 78, 71]),
    };
  };
  debuggerApi.attach = () => {};
  debuggerApi.isAttached = () => true;
  debuggerApi.detach = () => {};
  debuggerApi.sendCommand = async () => ({});

  return { commands, events, captureSawHidden, state };
}

test("screenshot hides a mounted virtual cursor during capture and restores it afterward", async (t) => {
  const { manager, contents, debuggerApi } = fixture();
  t.after(() => manager.dispose());
  const { commands, events, captureSawHidden } = installCursorOverlayMock(contents, debuggerApi);

  const tab = await manager.create({ ownerSessionId: "owner", activate: true });
  manager.setSurfaceVisible({ tabId: tab.id, visible: true, host: "sidebar" }, "owner");
  await manager.scroll(tab.id, "owner", { x: 100, y: 120, deltaY: 200 });
  assert.ok(commands.some((command) => command.type === "scroll"));

  await manager.screenshot(tab.id, "owner", { mode: "viewport", format: "png" });
  assert.deepEqual(events.slice(-3), ["cursor-hide", "capture", "cursor-show"]);
  assert.deepEqual(captureSawHidden, [true]);
});

test("screenshot restores cursor visibility on capture failure and skips hide when cursor is not mounted", async (t) => {
  const { manager, contents, debuggerApi } = fixture();
  t.after(() => manager.dispose());
  const { commands, events, state } = installCursorOverlayMock(contents, debuggerApi);

  const tab = await manager.create({ ownerSessionId: "owner", activate: true });
  manager.setSurfaceVisible({ tabId: tab.id, visible: true, host: "sidebar" }, "owner");

  // Never mounted -> no visibility commands should be injected.
  await manager.screenshot(tab.id, "owner", { mode: "viewport", format: "png" });
  assert.deepEqual(events, ["capture"]);
  assert.equal(commands.filter((command) => command.type === "visibility").length, 0);

  await manager.scroll(tab.id, "owner", { x: 100, y: 120, deltaY: 200 });
  commands.length = 0;
  events.length = 0;
  manager.captureViewportMetrics = async () => {
    throw new Error("metrics failed");
  };
  await assert.rejects(manager.screenshot(tab.id, "owner", { mode: "viewport", format: "png" }), /metrics failed/);
  assert.deepEqual(events, ["cursor-hide", "capture", "cursor-show"]);
  assert.equal(state.hidden, false);
  assert.equal(commands.at(-1).type, "visibility");
  assert.equal(commands.at(-1).hidden, false);
});

test("turning off highlight via settings revoke or local user takeover removes the mounted cursor overlay", async (t) => {
  const { manager, contents, debuggerApi, settings } = fixture();
  t.after(() => manager.dispose());
  const { commands, state } = installCursorOverlayMock(contents, debuggerApi);

  const tab = await manager.create({ ownerSessionId: "owner", activate: true });
  manager.setSurfaceVisible({ tabId: tab.id, visible: true, host: "sidebar" }, "owner");

  await manager.scroll(tab.id, "owner", { x: 100, y: 120, deltaY: 200 });
  assert.equal(state.mounted, true);
  commands.length = 0;

  // BrowserService.applySettingsSideEffects calls revokeAgentActions on automation changes.
  settings.automation.showActionHighlight = false;
  manager.revokeAgentActions();
  assert.ok(commands.some((command) => command.type === "remove"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(state.mounted, false);

  commands.length = 0;
  await manager.scroll(tab.id, "owner", { x: 100, y: 120, deltaY: 200 });
  assert.equal(commands.length, 0, "no overlay commands run while the setting is disabled");

  settings.automation.showActionHighlight = true;
  await manager.scroll(tab.id, "owner", { x: 100, y: 120, deltaY: 200 });
  assert.equal(state.mounted, true);
  commands.length = 0;

  const waitingForText = manager.wait(tab.id, "owner", { condition: "text", value: "absent", timeoutMs: 500 });
  const cancelled = assert.rejects(waitingForText, (error) => error.code === "USER_TOOK_CONTROL");
  let guard = 0;
  while (manager.list()[0].control !== "agent" && guard < 200) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    guard += 1;
  }
  assert.equal(manager.list()[0].control, "agent");
  contents.emit("before-input-event", { preventDefault() {} }, { type: "keyDown", key: "x" });
  await cancelled;
  assert.equal(manager.list()[0].control, "user");
  assert.ok(
    commands.some((command) => command.type === "remove"),
    "user takeover removes the overlay DOM node",
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(state.mounted, false);
});

test("cancellation during a real cursor glide aborts before wheel input and removes the overlay", async (t) => {
  const { manager, contents, debuggerApi } = fixture();
  t.after(() => manager.dispose());
  const { commands, events } = installCursorOverlayMock(contents, debuggerApi);

  const tab = await manager.create({ ownerSessionId: "owner", activate: true });
  manager.setSurfaceVisible({ tabId: tab.id, visible: true, host: "sidebar" }, "owner");

  const pending = manager.scroll(tab.id, "owner", { x: 100, y: 120, deltaY: 200 });
  const rejected = assert.rejects(pending, (error) => error.code === "CAPABILITY_LEASE_EXPIRED");
  while (!commands.some((command) => command.type === "move")) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  manager.revokeAgentActions();
  await rejected;

  assert.equal(events.includes("input-wheel"), false, "no wheel input reached the page after cancellation");
  assert.ok(
    commands.some((command) => command.type === "remove"),
    "revoked overlay was cleaned up",
  );
});

test("stationary repeated clicks still hold the cursor pre-click dwell so highlights stay visible", async (t) => {
  const { manager, contents, debuggerApi } = fixture();
  t.after(() => manager.dispose());
  const { commands } = installCursorOverlayMock(contents, debuggerApi);

  const tab = await manager.create({ ownerSessionId: "owner", activate: true });
  manager.setSurfaceVisible({ tabId: tab.id, visible: true, host: "sidebar" }, "owner");

  await manager.clickAt(tab.id, "owner", 200, 150);
  await manager.clickAt(tab.id, "owner", 200, 150);

  const moves = commands.filter((command) => command.type === "move");
  assert.ok(moves.length >= 2);
  // Distance between clicks is 0 (base duration would be 0), but minDurationMs keeps >=120ms.
  assert.ok(moves.at(-1).durationMs >= 120);
});

test("a script that fails to mount the overlay does not mark cursorMounted and trigger screenshot hide calls", async (t) => {
  const { manager, contents, debuggerApi } = fixture();
  t.after(() => manager.dispose());
  const { commands, events } = installCursorOverlayMock(contents, debuggerApi, { scriptSucceeds: false });

  const tab = await manager.create({ ownerSessionId: "owner", activate: true });
  manager.setSurfaceVisible({ tabId: tab.id, visible: true, host: "sidebar" }, "owner");
  await manager.scroll(tab.id, "owner", { x: 100, y: 120, deltaY: 200 });
  assert.ok(commands.some((command) => command.type === "scroll"));

  commands.length = 0;
  events.length = 0;
  await manager.screenshot(tab.id, "owner", { mode: "viewport", format: "png" });
  assert.equal(commands.filter((command) => command.type === "visibility").length, 0);
  assert.deepEqual(events, ["capture"]);
});

test("dragAt drags between viewport coordinates and rejects out-of-bounds points", async (t) => {
  const { manager, contents, debuggerApi } = fixture();
  t.after(() => manager.dispose());
  const { commands } = installCursorOverlayMock(contents, debuggerApi);
  const cdpCalls = [];
  debuggerApi.sendCommand = async (method, params) => {
    cdpCalls.push({ method, params });
    return {};
  };

  const tab = await manager.create({ ownerSessionId: "owner", activate: true });
  manager.setSurfaceVisible({ tabId: tab.id, visible: true, host: "sidebar" }, "owner");
  cdpCalls.length = 0;

  await assert.rejects(
    () => manager.dragAt(tab.id, "owner", { x: 20, y: 20 }, { x: 950, y: 40 }, 4),
    (error) => error.code === "INVALID_BROWSER_REQUEST",
  );
  assert.equal(cdpCalls.filter((entry) => entry.method === "Input.dispatchMouseEvent").length, 0);

  const result = await manager.dragAt(tab.id, "owner", { x: 40, y: 60 }, { x: 240, y: 180 }, 4);
  assert.deepEqual(result, { ok: true });

  const mouseEvents = cdpCalls
    .filter((entry) => entry.method === "Input.dispatchMouseEvent")
    .map((entry) => entry.params);
  const pressed = mouseEvents.find((entry) => entry.type === "mousePressed");
  const released = mouseEvents.findLast((entry) => entry.type === "mouseReleased");
  assert.equal(pressed?.x, 40);
  assert.equal(pressed?.y, 60);
  assert.equal(released?.x, 240);
  assert.equal(released?.y, 180);
  assert.ok(commands.some((command) => command.type === "drag"));
});

test("sendCdpCommand wraps Input.* commands as synthetic input so takeover is not triggered", async (t) => {
  const { manager, contents, debuggerApi, settings } = fixture();
  t.after(() => manager.dispose());
  settings.advancedBrowserMode.enabled = true;
  settings.automation.userTakeover = "takeover";
  installCursorOverlayMock(contents, debuggerApi);

  const observedControls = [];
  debuggerApi.sendCommand = async (method) => {
    if (method === "Input.dispatchMouseEvent" || method === "Runtime.evaluate") {
      const event = { preventDefault() {} };
      contents.emit("before-mouse-event", event, { type: "mouseDown" });
      contents.emit("before-input-event", event, { type: "keyDown", key: "a" });
      observedControls.push({ method, control: manager.list().find((entry) => entry.id === tab.id)?.control });
    }
    return { ok: true };
  };

  const tab = await manager.create({ ownerSessionId: "owner", activate: true });
  manager.setSurfaceVisible({ tabId: tab.id, visible: true, host: "sidebar" }, "owner");

  await manager.sendCdpCommand(tab.id, "owner", "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: 20,
    y: 20,
    button: "left",
    clickCount: 1,
  });
  assert.deepEqual(observedControls, [{ method: "Input.dispatchMouseEvent", control: "agent" }]);

  await assert.rejects(
    () => manager.sendCdpCommand(tab.id, "owner", "Runtime.evaluate", { expression: "1 + 1" }),
    (error) => error.code === "USER_TOOK_CONTROL",
  );
  assert.equal(observedControls.at(-1)?.control, "user");
});
