/**
 * Settings shell wiring for the dedicated 账号 tab: the sidebar lists it right
 * after General, and selecting it renders the official-account page directly
 * (no relay-mode radios in between), even while remoteControl.mode is custom.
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
  external: ["react", "react/jsx-runtime"],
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
  globalThis.window.piBridge = {
    getUiState: async () => ({ remoteControl: CUSTOM_CONFIG, backgroundMode: true }),
    setUiState: async () => {},
    getAccountState: async () => ({ status: "logged_out", apiUrl: "", devices: [] }),
    onAccountStateChanged: () => () => {},
    onUpdateState: () => () => {},
    getUpdateState: async () => ({}),
    openExternal: async () => {},
  };
}

async function mount(t) {
  installBridge();
  let renderer;
  await act(async () => {
    renderer = create(
      createElement(SettingsConfig, {
        open: true,
        cwd: null,
        sessionId: null,
        initialTab: "account",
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

function tabs(renderer) {
  return renderer.root.findAll((node) => node.type === "button" && node.props.role === "tab");
}

test("the sidebar lists the account tab right after general", async (t) => {
  const renderer = await mount(t);
  const labels = tabs(renderer).map((node) => nodeText(node).trim());
  assert.equal(labels[0], "General");
  assert.equal(labels[1], "Account");
  assert.ok(labels.includes("Devices"), `Devices tab missing from ${JSON.stringify(labels)}`);
  const selected = tabs(renderer).filter((node) => node.props["aria-selected"]);
  assert.equal(selected.length, 1);
  assert.equal(nodeText(selected[0]).trim(), "Account");
});

test("the account tab renders the sign-in panel while remote control is custom", async (t) => {
  const renderer = await mount(t);
  const html = JSON.stringify(renderer.toJSON());
  assert.match(html, /Official account/);
  assert.match(html, /Forgot password\?/);
  assert.match(html, /Custom relay \(VPS etc\.\)/);
  assert.match(html, /https:\/\/relay\.infocloud\.top/);
  // The relay-mode radios stay in the Devices tab, never in front of sign-in.
  assert.equal(renderer.root.findAll((node) => node.type === "input" && node.props.type === "radio").length, 0);
});
