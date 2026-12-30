import assert from "node:assert/strict";
import path from "node:path";
import test, { after, beforeEach } from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
after(() => {
  if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

// The hook reads and writes window.localStorage; provide a minimal in-memory store.
const store = new Map();
beforeEach(() => store.clear());
globalThis.window ??= {};
globalThis.window.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => void store.set(key, String(value)),
  removeItem: (key) => void store.delete(key),
};

const { usePinnedSidebarItems } = await importTestBundle("use-pinned-sidebar-items", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "usePinnedSidebarItems.ts")],
  external: ["react"],
});

function Probe({ sessions, onState }) {
  const state = usePinnedSidebarItems(sessions);
  onState(state);
  return null;
}

async function render(sessions) {
  const states = [];
  let renderer;
  await act(async () => {
    renderer = create(createElement(Probe, { sessions, onState: (s) => states.push(s) }));
  });
  return { states, renderer };
}

const sessions = [
  { id: "a", name: "A", modified: "3", cwd: "C:\\repo" },
  { id: "b", name: "B", modified: "2", cwd: "C:\\other" },
  { id: "c", name: "C", modified: "1", cwd: "C:\\repo" },
];

test("pinning a session moves it into the pinned list and persists the id", async () => {
  const { states, renderer } = await render(sessions);
  await act(async () => states.at(-1).toggleSessionPinned("b"));
  assert.deepEqual(
    states.at(-1).pinnedSessions.map((s) => s.id),
    ["b"],
  );
  assert.equal(store.get("pi-desktop:pinnedSessions"), JSON.stringify(["b"]));
  await act(async () => states.at(-1).toggleSessionPinned("b"));
  assert.deepEqual(states.at(-1).pinnedSessions, []);
  await act(async () => renderer.unmount());
});

test("pins for sessions that disappeared are pruned once the list is non-empty", async () => {
  store.set("pi-desktop:pinnedSessions", JSON.stringify(["a", "gone"]));
  const { states, renderer } = await render(sessions);
  assert.deepEqual([...states.at(-1).pinnedSessionIds].sort(), ["a"]);
  assert.equal(store.get("pi-desktop:pinnedSessions"), JSON.stringify(["a"]));
  await act(async () => renderer.unmount());
});

test("an empty session list does not clear stored pins", async () => {
  store.set("pi-desktop:pinnedSessions", JSON.stringify(["a"]));
  const { states, renderer } = await render([]);
  assert.deepEqual([...states.at(-1).pinnedSessionIds], ["a"]);
  await act(async () => renderer.unmount());
});

test("project pins ignore a trailing separator and case", async () => {
  const { states, renderer } = await render(sessions);
  await act(async () => states.at(-1).toggleProjectPinned("C:\\repo\\"));
  assert.equal(states.at(-1).isProjectPinned("c:\\REPO"), true);
  assert.equal(states.at(-1).isProjectPinned("C:\\other"), false);
  assert.equal(states.at(-1).isProjectPinned(null), false);
  assert.equal(store.get("pi-desktop:pinnedProjects"), JSON.stringify(["C:\\repo"]));
  await act(async () => states.at(-1).toggleProjectPinned("C:\\repo"));
  assert.equal(states.at(-1).isProjectPinned("C:\\repo"), false);
  await act(async () => renderer.unmount());
});

test("corrupt storage falls back to no pins", async () => {
  store.set("pi-desktop:pinnedSessions", "{not json");
  store.set("pi-desktop:pinnedProjects", JSON.stringify({ nope: 1 }));
  const { states, renderer } = await render(sessions);
  assert.deepEqual(states.at(-1).pinnedSessions, []);
  assert.equal(states.at(-1).isProjectPinned("C:\\repo"), false);
  await act(async () => renderer.unmount());
});
