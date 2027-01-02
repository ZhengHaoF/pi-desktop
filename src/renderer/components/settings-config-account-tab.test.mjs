/**
 * Settings shell wiring for the merged 账号和设备 tab: the sidebar lists it right
 * after General (no separate Devices entry), selecting it renders the merged page
 * directly (no relay-mode radios in between) even while remoteControl.mode is
 * custom, and the legacy `devices` deep link lands on the device pane with the
 * single nav entry highlighted.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "./ui/dom-test-env.mjs";

const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
after(() => {
  if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

const dom = installDomTestEnvironment();
after(() => dom.restore());
globalThis.window.matchMedia = (query) => ({
  matches: !query.includes("reduce"),
  media: query,
  addEventListener: () => {},
  removeEventListener: () => {},
});
globalThis.window.localStorage = { getItem: () => null, setItem: () => {} };
globalThis.window.navigator = { language: "en-US" };
globalThis.HTMLElement = class HTMLElement {};
// useTheme reads documentElement.classList; the settings shell also probes
// document for the dialog focus target.
const documentClasses = new Set();
Object.assign(globalThis.document, {
  documentElement: {
    classList: {
      contains: (name) => documentClasses.has(name),
      add: (name) => documentClasses.add(name),
      remove: (name) => documentClasses.delete(name),
      toggle: (name, on) => (on ? documentClasses.add(name) : documentClasses.delete(name)),
    },
    style: {},
  },
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
  contains: () => false,
});

const { SettingsConfig } = await importTestBundle("settings-config-account-tab", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: 'export {SettingsConfig} from "./SettingsConfig.tsx";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react/jsx-runtime", "@rc-component/qrcode"],
  loader: { ".png": "dataurl" },
  plugins: [inlinePortalPlugin],
});

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function nodeText(value) {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(nodeText).join("");
  if (value?.props?.children !== undefined) return nodeText(value.props.children);
  if (value?.children !== undefined) return nodeText(value.children);
  return "";
}

const CUSTOM_CONFIG = { enabled: true, mode: "custom", relayUrl: "ws://82.156.168.149:8788/ws", lanPort: 8788 };

function installBridge() {
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  globalThis.window.piBridge = {
    getUiState: async () => ({ remoteControl: CUSTOM_CONFIG, backgroundMode: true }),
    setUiState: async () => {},
    getRemoteStatus: async () => ({ state: "disabled" }),
    onRemoteStatus: () => () => {},
    getRelayServiceStatus: async () => ({ state: "idle" }),
    onRelayServiceStatus: () => () => {},
    listLanAddresses: async () => [],
    reconnectRemote: async () => {},
    getAccountState: async () => ({ status: "logged_out", apiUrl: "", devices: [] }),
    onAccountStateChanged: () => () => {},
    getManagedProcessCapability: async () => ({ ready: false }),
    onUpdateState: () => () => {},
    getUpdateState: async () => ({}),
    openExternal: async () => {},
  };
}

async function mount(t, tab = "account") {
  installBridge();
  let renderer;
  await act(async () => {
    renderer = create(
      createElement(SettingsConfig, {
        open: true,
        cwd: null,
        sessionId: null,
        initialTab: tab,
        onClose: () => {},
        onModelsChanged: () => {},
        onPluginsReloaded: () => {},
        onChannelsChanged: () => {},
        chatAppearance: { fontSize: "standard", layout: "fixed" },
        chatAppearanceSaving: false,
        onChatAppearanceChange: async () => {},
      }),
      {
        createNodeMock: () => ({
          getBoundingClientRect: () => ({ top: 0, left: 0, width: 960, height: 600, bottom: 600, right: 960 }),
          closest: () => null,
          contains: () => false,
          focus: () => {},
          scrollIntoView: () => {},
        }),
      },
    );
    await flush();
  });
  t.after(async () => {
    await act(async () => renderer.unmount());
    delete globalThis.window.piBridge;
  });
  return renderer;
}

/** Settings nav tabs only: the merged page's own pane tabs also carry role="tab". */
function tabs(renderer) {
  return renderer.root.findAll(
    (node) =>
      node.type === "button" && node.props.role === "tab" && node.props["aria-controls"] === "settings-tabpanel",
  );
}

test("the sidebar lists one merged account tab right after general", async (t) => {
  const renderer = await mount(t);
  const labels = tabs(renderer).map((node) => nodeText(node).trim());
  assert.equal(labels[0], "General");
  assert.equal(labels[1], "Account & Devices");
  assert.equal(labels.includes("Devices"), false, `a separate Devices tab is still listed: ${JSON.stringify(labels)}`);
  const selected = tabs(renderer).filter((node) => node.props["aria-selected"]);
  assert.equal(selected.length, 1);
  assert.equal(nodeText(selected[0]).trim(), "Account & Devices");
  // The selected nav entry owns the tabpanel label.
  const panel = renderer.root.find(
    (node) => node.type === "div" && node.props.role === "tabpanel" && node.props.id === "settings-tabpanel",
  );
  assert.equal(panel.props["aria-labelledby"], "settings-tab-account");
});

test("the account tab renders the shared connection header while remote control is custom, with sign-in behind the header toggle", async (t) => {
  const renderer = await mount(t);
  const html = JSON.stringify(renderer.toJSON());
  assert.match(html, /Custom relay \(VPS etc\.\)/);
  // The header shows the relay address this mode dials, once.
  assert.match(html, /ws:\/\/82\.156\.168\.149:8788\/ws/);
  // Shared header: identity, relay state and the connection facts render once.
  assert.match(html, /Not signed in/);
  assert.match(html, /Sign in to link this computer automatically\./);
  assert.match(html, /Enable remote control/);
  assert.match(html, /Connection mode/);
  assert.match(html, /This PC/);
  // The sign-in form starts collapsed behind the header toggle...
  assert.doesNotMatch(html, /Forgot password\?/);
  const toggle = renderer.root
    .findAll((node) => node.type === "button")
    .find((node) => node.props["aria-controls"] === "settings-account-auth-form");
  assert.ok(toggle, "header sign-in toggle not found");
  await act(async () => {
    toggle.props.onClick();
    await flush();
  });
  assert.match(JSON.stringify(renderer.toJSON()), /Forgot password\?/);
  // The relay-mode radios stay in the collapsed server editor, never in front of sign-in.
  assert.equal(renderer.root.findAll((node) => node.type === "input" && node.props.type === "radio").length, 0);
});

test("the legacy devices deep link opens the merged page on a device tab", async (t) => {
  const renderer = await mount(t, "devices");
  const labels = tabs(renderer).map((node) => nodeText(node).trim());
  assert.equal(labels[1], "Account & Devices");
  assert.equal(labels.includes("Devices"), false);
  const selected = tabs(renderer).filter((node) => node.props["aria-selected"]);
  assert.equal(selected.length, 1);
  assert.equal(nodeText(selected[0]).trim(), "Account & Devices");

  const paneTabs = renderer.root.findAll(
    (node) =>
      node.type === "button" && node.props.role === "tab" && node.props.id?.startsWith("settings-account-devices-tab-"),
  );
  assert.deepEqual(
    paneTabs.map((node) => nodeText(node).trim()),
    ["Phone", "Computers"],
  );
  assert.deepEqual(
    paneTabs.map((node) => node.props["aria-selected"]),
    [false, true],
  );

  const html = JSON.stringify(renderer.toJSON());
  assert.match(html, /Enable remote control above and wait for the relay connection\./);
  assert.doesNotMatch(html, /Forgot password\?/);
});

test("Permissions → Open Devices settings lands on the merged page's device tab", async (t) => {
  const renderer = await mount(t, "permissions");
  const jump = renderer.root.find(
    (node) => node.type === "button" && node.props["aria-label"] === "Open Devices settings",
  );
  await act(async () => {
    jump.props.onClick();
    await flush();
  });

  const navTabs = tabs(renderer);
  const selected = navTabs.filter((node) => node.props["aria-selected"]);
  assert.equal(selected.length, 1);
  assert.equal(nodeText(selected[0]).trim(), "Account & Devices");

  const paneTabs = renderer.root.findAll(
    (node) =>
      node.type === "button" && node.props.role === "tab" && node.props.id?.startsWith("settings-account-devices-tab-"),
  );
  assert.deepEqual(
    paneTabs.map((node) => nodeText(node).trim()),
    ["Phone", "Computers"],
  );
  assert.deepEqual(
    paneTabs.map((node) => node.props["aria-selected"]),
    [false, true],
  );
});
