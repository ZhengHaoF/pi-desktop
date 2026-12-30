import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { BrowserDock } = await importTestBundle("browser-dock", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "BrowserDock.tsx")],
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  jsx: "automatic",
  external: ["react", "react/jsx-runtime"],
  plugins: [inlinePortalPlugin],
});
const textOf = (node) => (typeof node === "string" ? node : (node?.children?.map(textOf).join("") ?? ""));
const temporary = { id: "temporary", name: "Temporary" };
const extra = { id: "extra", name: "Extra" };
async function dock(t) {
  const env = installDomTestEnvironment();
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  const prevCaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const state = {
    settings: {
      settings: {
        enabled: true,
        panel: { defaultProfileId: "temporary" },
        navigation: { networkIsolation: "best-effort" },
      },
    },
    profiles: [temporary, extra],
    tabs: [],
    activeTabId: null,
    downloads: [],
    permissionRequests: [],
  };
  const creations = [],
    navigations = [];
  let listener, ui;
  const bridge = {
    browserGetState: async () => structuredClone(state),
    onBrowserEvent: (f) => {
      listener = f;
      return () => {
        listener = undefined;
      };
    },
    browserSetSurfaceVisible: async () => {},
    async browserCreateUserTab(input) {
      creations.push(input);
      if (input.url === "blocked.test") throw new Error("NAVIGATION_BLOCKED");
      const tab = { ...input, id: "tab-" + creations.length, title: "Test", url: input.url ?? "about:blank" };
      state.tabs.push(tab);
      state.activeTabId = tab.id;
      return tab;
    },
    async browserNavigateUser(...args) {
      navigations.push(args);
    },
  };
  globalThis.window.piBridge = bridge;
  globalThis.window.setInterval = () => 1;
  globalThis.window.clearInterval = () => {};
  t.after(async () => {
    await act(async () => ui?.unmount());
    env.restore();
    if (prevRaf) Object.defineProperty(globalThis, "requestAnimationFrame", prevRaf);
    else delete globalThis.requestAnimationFrame;
    if (prevCaf) Object.defineProperty(globalThis, "cancelAnimationFrame", prevCaf);
    else delete globalThis.cancelAnimationFrame;
  });
  await act(async () => {
    ui = create(createElement(BrowserDock, { visible: true, ownerSessionId: "owner" }), {
      createNodeMock: () => ({
        getBoundingClientRect: () => ({ top: 100, left: 40, width: 180, height: 32, bottom: 132 }),
        closest: () => null,
        contains: () => false,
        scrollIntoView: () => {},
        focus: () => {},
      }),
    });
  });
  const input = () => ui.root.findByType("input");
  const button = (label) => ui.root.find((node) => node.type === "button" && node.props["aria-label"] === label);
  const ensureMoreOpen = async () => {
    if (ui.root.findAll((node) => node.type === "button" && node.props["aria-label"] === "Profile for new tabs").length)
      return;
    await act(async () => button("More browser actions").props.onClick());
  };
  const selectTrigger = () => button("Profile for new tabs");
  const openProfileList = async () => {
    await ensureMoreOpen();
    if (!ui.root.findAll((node) => node.type === "div" && node.props.role === "listbox").length) {
      await act(async () => selectTrigger().props.onClick());
    }
  };
  const selectProfile = async (label) => {
    await openProfileList();
    const option = ui.root.find(
      (node) => node.type === "div" && node.props.role === "option" && node.children.includes(label),
    );
    await act(async () => option.props.onClick());
  };
  const profileOptions = async () => {
    await openProfileList();
    const labels = ui.root
      .findAll((node) => node.type === "div" && node.props.role === "option")
      .map((node) => node.children.at(-1));
    await act(async () => selectTrigger().props.onClick());
    return labels;
  };
  return {
    ui,
    creations,
    navigations,
    input,
    ensureMoreOpen,
    selectTrigger,
    selectProfile,
    profileOptions,
    switchOwner: async (ownerSessionId) =>
      act(async () => ui.update(createElement(BrowserDock, { visible: true, ownerSessionId }))),
    plus: async () =>
      act(async () => ui.root.find((node) => node.type === "button" && node.props.title === "New tab").props.onClick()),
    change: async (el, value) => act(async () => el().props.onChange({ target: { value } })),
    submit: async () => act(async () => ui.root.findByType("form").props.onSubmit({ preventDefault() {} })),
    emit: async (profiles) =>
      act(async () => listener({ type: "profiles-changed", profiles, defaultProfileId: "temporary" })),
  };
}
test("Enter in an empty dock creates one tab with the typed address, selected profile and current owner", async (t) => {
  const f = await dock(t);
  await f.selectProfile("Extra");
  await f.change(f.input, "  example.org  ");
  await f.submit();
  assert.deepEqual(f.creations, [{ url: "example.org", profileId: "extra", ownerSessionId: "owner", activate: true }]);
  assert.equal(f.navigations.length, 0);
  await f.change(f.input, "https://example.com");
  await f.submit();
  assert.deepEqual(f.navigations, [["tab-1", "https://example.com", "owner"]]);
  assert.equal(f.creations.length, 1);
});
test("an empty session cannot see or submit the previous session's URL or address draft", async (t) => {
  const f = await dock(t);
  await f.change(f.input, "https://example.org/");
  await f.submit();
  await f.switchOwner("other");
  assert.equal(f.input().props.value, "");
  await f.submit();
  assert.equal(f.creations.length, 1);
  await f.change(f.input, "https://example.com/");
  await f.switchOwner("owner");
  assert.equal(f.input().props.value, "https://example.org/");
  await f.change(f.input, "unsent.example");
  await f.switchOwner("other");
  assert.equal(f.input().props.value, "");
  assert.deepEqual(f.navigations, []);
});
test("plus uses the first typed address but never duplicates a loaded tab's URL", async (t) => {
  const f = await dock(t);
  await f.change(f.input, " first.example ");
  await f.plus();
  assert.equal(f.creations[0].url, "first.example");
  await f.plus();
  assert.equal(f.creations[1].url, undefined);
});
test("a failed first address is editable and the empty view button respects a typed URL", async (t) => {
  const f = await dock(t);
  await f.change(f.input, "blocked.test");
  await f.submit();
  assert.match(JSON.stringify(f.ui.toJSON()), /blocked by policy/);
  assert.equal(f.input().props.value, "blocked.test");
  await f.change(f.input, "retry.test");
  await act(async () =>
    f.ui.root.find((node) => node.type === "button" && node.children.includes("Open a new tab")).props.onClick(),
  );
  assert.equal(f.creations.at(-1).url, "retry.test");
  assert.doesNotMatch(JSON.stringify(f.ui.toJSON()), /blocked by policy/);
});
test("profile changes reach an open dock without losing drafts, selected profile or existing tabs", async (t) => {
  const f = await dock(t);
  await f.selectProfile("Extra");
  await f.change(f.input, "keep this draft");
  const third = { id: "new", name: "New profile" };
  await f.emit([temporary, extra, third]);
  assert.deepEqual(await f.profileOptions(), ["Temporary", "Extra", "New profile"]);
  assert.equal(textOf(f.selectTrigger()).includes("Extra"), true);
  await f.emit([temporary, { ...extra, name: "Renamed" }, third]);
  assert.deepEqual(await f.profileOptions(), ["Temporary", "Renamed", "New profile"]);
  await f.emit([temporary, third]);
  assert.equal(textOf(f.selectTrigger()).includes("Temporary"), true);
  assert.equal(f.input().props.value, "keep this draft");
  assert.deepEqual(f.creations, []);
});
