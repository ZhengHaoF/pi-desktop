import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { BrowserDock, beginBrowserOcclusion } = await importTestBundle("src/renderer/components/browser/dock", {
  packages: "external",
  stdin: {
    contents:
      'export { BrowserDock } from "./BrowserDock.tsx";\nexport { beginBrowserOcclusion } from "@/lib/browser-occlusion";',
    resolveDir: import.meta.dirname,
    sourcefile: "dock-test.tsx",
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  jsx: "automatic",
  external: ["react", "react/jsx-runtime"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "browser-dock-i18n",
      setup(build) {
        build.onResolve({ filter: /^@\/i18n$/ }, () => ({ path: "i18n", namespace: "i18n-stub" }));
        build.onLoad({ filter: /.*/, namespace: "i18n-stub" }, () => ({
          contents: "export const useI18n = () => ({ t: (_key, fallback) => fallback });",
        }));
      },
    },
  ],
});

test("BrowserDock reflects Agent device events, calls the device bridge and restores its surface after menus", async () => {
  const env = installDomTestEnvironment();
  const calls = [],
    visibility = [];
  let listener, renderer;
  const tab = {
    id: "tab",
    ownerSessionId: null,
    url: "https://example.com",
    title: "Example",
    device: { mode: "desktop" },
  };
  globalThis.window.piBridge = {
    browserGetState: async () => ({
      settings: {
        settings: {
          enabled: true,
          panel: { defaultProfileId: "temporary" },
          navigation: { networkIsolation: "best-effort" },
        },
      },
      tabs: [tab],
      activeTabId: "tab",
      profiles: [{ id: "temporary", name: "Temporary" }],
      downloads: [],
      permissionRequests: [],
      handoffs: [],
      userTakeoverSessionIds: [],
    }),
    onBrowserEvent(fn) {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    browserSetSurfaceVisible: async (input) => {
      visibility.push(input.visible);
    },
    browserSetDeviceMode: async (tabId, device) => {
      calls.push({ tabId, device });
      return { ...tab, device };
    },
  };
  try {
    await act(async () => {
      renderer = create(createElement(BrowserDock, { visible: true, ownerSessionId: "session" }));
    });
    const button = (label) =>
      renderer.root.find((node) => node.type === "button" && node.props["aria-label"] === label);
    await act(async () => button("Device mode").props.onClick());
    assert.deepEqual(calls.at(-1), { tabId: "tab", device: { mode: "preset", presetId: "galaxy-a55" } });
    await act(async () =>
      listener({
        type: "tab-updated",
        tab: {
          ...tab,
          device: {
            mode: "mobile",
            presetId: "galaxy-a55",
            width: 360,
            height: 800,
            dpr: 3,
            orientation: "portrait",
            touch: true,
          },
        },
      }),
    );
    assert.equal(button("Exit device mode").props["aria-pressed"], true);
    // Device mode exposes the host surface around the centered native view;
    // it must carry the class that paints it --bg-sidebar (#f5f6f8 light).
    assert.equal(
      renderer.root.find((node) => node.props?.["data-browser-surface"])?.props.className,
      "browser-surface-device",
    );
    assert.equal(
      renderer.root.find((node) => node.type === "input" && node.props["aria-label"] === "Viewport width").props.value,
      "360",
    );
    await act(async () => button("Rotate device").props.onClick());
    assert.deepEqual(calls.at(-1).device, { mode: "rotate" });
    await act(async () => button("More browser actions").props.onClick());
    assert.equal(visibility.at(-1), false);
    await act(async () => button("More browser actions").props.onClick());
    assert.equal(visibility.at(-1), true);
    await act(async () => button("Exit device mode").props.onClick());
    assert.deepEqual(calls.at(-1).device, { mode: "desktop" });

    await act(async () => listener({ type: "user-takeover", sessionId: "session" }));
    assert.match(JSON.stringify(renderer.toJSON()), /AI is paused/);
    await act(async () =>
      listener({
        type: "browser-resume-resolved",
        requestId: "resume",
        sessionId: "session",
        outcome: "denied",
      }),
    );
    assert.match(JSON.stringify(renderer.toJSON()), /AI is paused/);
    await act(async () =>
      listener({
        type: "browser-resume-resolved",
        requestId: "resume",
        sessionId: "session",
        outcome: "allowed",
      }),
    );
    assert.doesNotMatch(JSON.stringify(renderer.toJSON()), /AI is paused/);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    env.restore();
  }
});

test("BrowserDock never presents or drives a tab owned by another session", async () => {
  const env = installDomTestEnvironment();
  const visibility = [];
  const bounds = [];
  const activations = [];
  const created = [];
  let renderer;
  const foreign = {
    id: "foreign",
    ownerSessionId: "session-1",
    url: "http://localhost:8080/",
    title: "Local",
    device: {
      mode: "mobile",
      presetId: "galaxy-a55",
      width: 360,
      height: 800,
      dpr: 3,
      orientation: "portrait",
      touch: true,
    },
    lastActiveAt: 2,
  };
  globalThis.window.piBridge = {
    browserGetState: async () => ({
      settings: {
        settings: {
          enabled: true,
          panel: { defaultProfileId: "temporary" },
          navigation: { networkIsolation: "best-effort" },
        },
      },
      tabs: [foreign],
      activeTabId: foreign.id,
      profiles: [{ id: "temporary", name: "Temporary" }],
      downloads: [],
      permissionRequests: [],
      handoffs: [],
      userTakeoverSessionIds: [],
    }),
    onBrowserEvent: () => () => undefined,
    browserSetSurfaceVisible: async (input, ownerSessionId) => {
      visibility.push({ input, ownerSessionId });
    },
    browserSetBounds: async (input) => {
      bounds.push(input);
    },
    browserActivateTab: async (...args) => {
      activations.push(args);
    },
    browserCreateUserTab: async (input) => {
      created.push(input);
      return { ...foreign, id: "mine", ownerSessionId: input.ownerSessionId, url: "https://example.com/" };
    },
  };
  try {
    await act(async () => {
      renderer = create(createElement(BrowserDock, { visible: true, ownerSessionId: "session-2" }));
    });
    const address = renderer.root.find(
      (node) => node.type === "input" && node.props["aria-label"] === "Browser address",
    );
    assert.equal(address.props.value, "");
    assert.equal(
      renderer.root.findAll((node) => node.type === "input" && node.props["aria-label"] === "Viewport width").length,
      0,
    );
    assert.equal(bounds.length, 0);
    assert.equal(activations.length, 0);
    assert.ok(visibility.length > 0);
    assert.ok(visibility.every(({ input }) => input.tabId !== foreign.id));
    assert.equal(visibility.at(-1).ownerSessionId, "session-2");
    const openNewTab = renderer.root.find((node) => node.type === "button" && node.props.children === "Open a new tab");
    await act(async () => openNewTab.props.onClick());
    assert.deepEqual(created.at(-1), { profileId: "temporary", ownerSessionId: "session-2", activate: true });
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    env.restore();
  }
});

test("BrowserDock only shows handoffs owned by the current session", async () => {
  const env = installDomTestEnvironment();
  const handoff = (id, sessionId, message) => ({
    id,
    sessionId,
    tabId: `tab-${id}`,
    kind: "login",
    origin: "https://example.com",
    title: "Example",
    message,
    createdAt: 1,
    expiresAt: 2,
  });
  let renderer;
  globalThis.window.piBridge = {
    browserGetState: async () => ({
      settings: {
        settings: {
          enabled: true,
          panel: { defaultProfileId: "temporary" },
          navigation: { networkIsolation: "best-effort" },
        },
      },
      tabs: [],
      activeTabId: null,
      profiles: [{ id: "temporary", name: "Temporary" }],
      downloads: [],
      permissionRequests: [],
      handoffs: [handoff("foreign", "session-a", "FOREIGN_HANDOFF"), handoff("mine", "session-b", "CURRENT_HANDOFF")],
      userTakeoverSessionIds: [],
    }),
    onBrowserEvent: () => () => undefined,
    browserSetSurfaceVisible: async () => undefined,
  };
  try {
    await act(async () => {
      renderer = create(createElement(BrowserDock, { visible: true, ownerSessionId: "session-b" }));
    });
    const output = JSON.stringify(renderer.toJSON());
    assert.doesNotMatch(output, /FOREIGN_HANDOFF/);
    assert.match(output, /CURRENT_HANDOFF/);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    env.restore();
  }
});

test("BrowserDock switches to the selected session's tab when another session owns the active tab", async () => {
  const env = installDomTestEnvironment();
  const activations = [];
  const visibility = [];
  let listener;
  let renderer;
  const foreign = {
    id: "foreign",
    ownerSessionId: "session-1",
    url: "https://foreign.example/",
    title: "Foreign",
    lastActiveAt: 3,
  };
  const mine = {
    id: "mine",
    ownerSessionId: "session-2",
    url: "https://mine.example/",
    title: "Mine",
    lastActiveAt: 7,
  };
  let activeTabId = foreign.id;
  globalThis.window.piBridge = {
    browserGetState: async () => ({
      settings: {
        settings: {
          enabled: true,
          panel: { defaultProfileId: "temporary" },
          navigation: { networkIsolation: "best-effort" },
        },
      },
      tabs: [foreign, mine],
      activeTabId,
      profiles: [{ id: "temporary", name: "Temporary" }],
      downloads: [],
      permissionRequests: [],
      handoffs: [],
      userTakeoverSessionIds: [],
    }),
    onBrowserEvent: (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    browserSetSurfaceVisible: async (input, ownerSessionId) => {
      visibility.push({ input, ownerSessionId });
    },
    browserSetBounds: async () => undefined,
    browserActivateTab: async (...args) => {
      activations.push(args);
    },
  };
  try {
    await act(async () => {
      renderer = create(createElement(BrowserDock, { visible: true, ownerSessionId: "session-2" }));
    });
    assert.deepEqual(activations.at(-1), ["mine", "session-2"]);
    activeTabId = mine.id;
    await act(async () => listener({ type: "active-tab-changed", tabId: mine.id }));
    const address = renderer.root.find(
      (node) => node.type === "input" && node.props["aria-label"] === "Browser address",
    );
    assert.equal(address.props.value, "https://mine.example/");
    assert.ok(visibility.some(({ input }) => input.tabId === "mine" && input.visible === true));
    assert.ok(visibility.every(({ input }) => input.tabId !== foreign.id));
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    env.restore();
  }
});

test("BrowserDock hides its native surface while a fullscreen overlay is open", async () => {
  const env = installDomTestEnvironment();
  const visibility = [];
  let renderer;
  const tab = {
    id: "tab",
    ownerSessionId: null,
    url: "https://example.com",
    title: "Example",
  };
  globalThis.window.piBridge = {
    browserGetState: async () => ({
      settings: {
        settings: {
          enabled: true,
          panel: { defaultProfileId: "temporary" },
          navigation: { networkIsolation: "best-effort" },
        },
      },
      tabs: [tab],
      activeTabId: "tab",
      profiles: [{ id: "temporary", name: "Temporary" }],
      downloads: [],
      permissionRequests: [],
      handoffs: [],
      userTakeoverSessionIds: [],
    }),
    onBrowserEvent: () => () => undefined,
    browserSetSurfaceVisible: async (input) => {
      visibility.push(input.visible);
    },
  };
  try {
    await act(async () => {
      renderer = create(createElement(BrowserDock, { visible: true, ownerSessionId: "session" }));
    });
    assert.equal(visibility.at(-1), true);
    // Mounting an occluding overlay (image lightbox) must hide the native
    // surface; releasing it restores the surface without remounting the dock.
    let release;
    await act(async () => {
      release = beginBrowserOcclusion();
    });
    assert.equal(visibility.at(-1), false);
    await act(async () => {
      release();
    });
    assert.equal(visibility.at(-1), true);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    env.restore();
  }
});

test("BrowserDock exposes exit action when desktop fixed viewport sizing is active", async () => {
  const env = installDomTestEnvironment();
  const calls = [];
  let renderer;
  const tab = {
    id: "tab",
    ownerSessionId: null,
    url: "http://localhost:5173/",
    title: "Vite",
    device: { mode: "desktop", width: 1280, height: 800, dpr: 1 },
  };
  globalThis.window.piBridge = {
    browserGetState: async () => ({
      settings: {
        settings: {
          enabled: true,
          panel: { defaultProfileId: "temporary" },
          navigation: { networkIsolation: "best-effort" },
        },
      },
      tabs: [tab],
      activeTabId: "tab",
      profiles: [{ id: "temporary", name: "Temporary" }],
      downloads: [],
      permissionRequests: [],
      handoffs: [],
      userTakeoverSessionIds: [],
    }),
    onBrowserEvent: () => () => undefined,
    browserSetSurfaceVisible: async () => undefined,
    browserSetDeviceMode: async (tabId, device) => {
      calls.push({ tabId, device });
      return { ...tab, device };
    },
  };
  try {
    await act(async () => {
      renderer = create(createElement(BrowserDock, { visible: true, ownerSessionId: "session" }));
    });
    const exitButton = renderer.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Exit device mode",
    );
    assert.equal(exitButton.props["aria-pressed"], true);
    await act(async () => exitButton.props.onClick());
    assert.deepEqual(calls.at(-1), { tabId: "tab", device: { mode: "desktop" } });
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    env.restore();
  }
});

test("BrowserDock toggles between sidebar and detached global browser window", async () => {
  const env = installDomTestEnvironment();
  const presentations = [];
  const focuses = [];
  const visibility = [];
  let listener, renderer;
  const tabA = { id: "tab-a", ownerSessionId: "session-1", url: "https://a.example/", title: "A", lastActiveAt: 1 };
  const tabB = { id: "tab-b", ownerSessionId: "session-2", url: "https://b.example/", title: "B", lastActiveAt: 2 };
  globalThis.window.piBridge = {
    browserGetState: async () => ({
      settings: {
        settings: {
          enabled: true,
          panel: { defaultProfileId: "temporary" },
          navigation: { networkIsolation: "best-effort" },
        },
      },
      tabs: [tabA, tabB],
      activeTabId: "tab-a",
      presentation: "sidebar",
      profiles: [{ id: "temporary", name: "Temporary" }],
      downloads: [],
      permissionRequests: [],
      handoffs: [],
      userTakeoverSessionIds: [],
    }),
    onBrowserEvent: (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
    browserSetSurfaceVisible: async (input) => {
      visibility.push(input);
    },
    browserSetPresentation: async (mode, ownerSessionId) => {
      presentations.push({ mode, ownerSessionId });
      return mode;
    },
    browserFocusDetachedWindow: async () => {
      focuses.push(true);
    },
  };
  try {
    await act(async () => {
      renderer = create(createElement(BrowserDock, { visible: true, ownerSessionId: "session-1", host: "sidebar" }));
    });
    const popOutButton = renderer.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Open in separate window",
    );
    await act(async () => popOutButton.props.onClick());
    assert.deepEqual(presentations.at(-1), { mode: "window", ownerSessionId: "session-1" });

    await act(async () => listener({ type: "presentation-changed", presentation: "window", focus: true }));
    const focusButton = renderer.root.find((node) => node.type === "button" && node.props.children === "Focus window");
    await act(async () => focusButton.props.onClick());
    assert.equal(focuses.length, 1);

    const dockBackButton = renderer.root.find(
      (node) => node.type === "button" && node.props.children === "Dock to sidebar",
    );
    await act(async () => dockBackButton.props.onClick());
    assert.deepEqual(presentations.at(-1), { mode: "sidebar", ownerSessionId: "session-1" });
    await act(async () => renderer.unmount());

    visibility.length = 0;
    await act(async () => {
      renderer = create(createElement(BrowserDock, { visible: true, ownerSessionId: null, host: "window" }));
    });
    const tabButtons = renderer.root.findAll((node) => node.type === "button" && node.props.role === "tab");
    assert.equal(tabButtons.length, 2);
    assert.ok(visibility.some((input) => input.host === "window" && input.tabId === "tab-a" && input.visible === true));
    const windowDockBack = renderer.root.find(
      (node) => node.type === "button" && node.props["aria-label"] === "Dock to sidebar",
    );
    await act(async () => windowDockBack.props.onClick());
    assert.deepEqual(presentations.at(-1), { mode: "sidebar", ownerSessionId: null });
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    env.restore();
  }
});
