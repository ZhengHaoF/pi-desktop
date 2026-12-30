import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { createElement, useState } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
after(() => {
  if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

const { DEFAULT_SESSION_PANEL, DRAFT_PANEL_KEY, sessionPanelKey, useSessionPanelState } = await importTestBundle(
  "use-session-panel-state",
  {
    packages: "external",
    entryPoints: [path.join(import.meta.dirname, "useSessionPanelState.ts")],
    external: ["react"],
    alias: { "@": path.resolve(import.meta.dirname, "..") },
  },
);

// Mirrors AppShell: the panel is ordinary component state and the hook only says
// which snapshot to restore. `latest` exposes the current state to the test.
let latest = null;

function Probe({ sessionId }) {
  const [panel, setPanel] = useState({
    open: DEFAULT_SESSION_PANEL.open,
    activeTabId: DEFAULT_SESSION_PANEL.activeTabId,
  });
  useSessionPanelState({
    sessionId,
    open: panel.open,
    activeTabId: panel.activeTabId,
    onRestore: setPanel,
  });
  latest = { panel, setPanel };
  return null;
}

async function mount(sessionId) {
  let renderer;
  await act(async () => {
    renderer = create(createElement(Probe, { sessionId }));
  });
  return renderer;
}

async function switchTo(renderer, sessionId) {
  await act(async () => {
    renderer.update(createElement(Probe, { sessionId }));
  });
}

async function setPanel(open, activeTabId) {
  await act(async () => {
    latest.setPanel({ open, activeTabId });
  });
}

test("a conversation starts with the panel closed on the home tab", async () => {
  const renderer = await mount("session-a");
  assert.deepEqual(latest.panel, { open: false, activeTabId: "home" });
  await act(async () => renderer.unmount());
});

test("opening the panel in one conversation does not open it in the next", async () => {
  const renderer = await mount("session-a");
  await setPanel(true, "browser");

  await switchTo(renderer, "session-b");
  // The complaint this covers: the panel used to stay open across the switch.
  assert.deepEqual(latest.panel, { open: false, activeTabId: "home" });

  await switchTo(renderer, "session-a");
  assert.deepEqual(latest.panel, { open: true, activeTabId: "browser" });
  await act(async () => renderer.unmount());
});

test("the selected tool tab is remembered per conversation, not globally", async () => {
  const renderer = await mount("session-a");
  await setPanel(true, "processes");

  await switchTo(renderer, "session-b");
  await setPanel(true, "browser");

  await switchTo(renderer, "session-a");
  assert.deepEqual(latest.panel, { open: true, activeTabId: "processes" });

  await switchTo(renderer, "session-b");
  assert.deepEqual(latest.panel, { open: true, activeTabId: "browser" });
  await act(async () => renderer.unmount());
});

test("a draft that becomes a session keeps the panel the user just opened", async () => {
  const renderer = await mount(null);
  await setPanel(true, "browser");

  await switchTo(renderer, "session-new");
  assert.deepEqual(latest.panel, { open: true, activeTabId: "browser" });
  await act(async () => renderer.unmount());
});

test("closing the panel in a conversation leaves other conversations untouched", async () => {
  const renderer = await mount("session-a");
  await setPanel(true, "explorer");
  await switchTo(renderer, "session-b");
  await setPanel(true, "explorer");

  await switchTo(renderer, "session-a");
  await setPanel(false, "explorer");
  await switchTo(renderer, "session-b");
  assert.deepEqual(latest.panel, { open: true, activeTabId: "explorer" });
  await act(async () => renderer.unmount());
});

test("sessionPanelKey buckets every session-less screen under one draft key", () => {
  assert.equal(sessionPanelKey("session-a"), "session-a");
  assert.equal(sessionPanelKey(null), DRAFT_PANEL_KEY);
  assert.equal(sessionPanelKey(undefined), DRAFT_PANEL_KEY);
});
