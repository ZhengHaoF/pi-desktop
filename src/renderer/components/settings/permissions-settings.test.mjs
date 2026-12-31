import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { PermissionsSettings, api } = await importTestBundle("permissions-settings-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: 'export {PermissionsSettings} from "./PermissionsSettings.tsx";export * as api from "@/lib/api-client";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "permissions-settings-api",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/api-client$/ }, () => ({ path: "api", namespace: "permissions-test" }));
        build.onResolve({ filter: /^@\/i18n$/ }, () => ({ path: "i18n", namespace: "permissions-test" }));
        build.onLoad({ filter: /.*/, namespace: "permissions-test" }, ({ path }) => ({
          contents:
            path === "i18n"
              ? 'export function useI18n(){return {t:(_key,fallback)=>fallback,language:"en-US"};}'
              : `
                export const state = {disabledTools:[],failTools:false,aiEnabled:false,webEnabled:false,calls:[]};
                export async function call(method,params){
                  state.calls.push({method,params});
                  if(state.failTools) throw new Error("failed");
                  if(method==="settings.getToolPermissions") return {version:1,disabledTools:[...state.disabledTools]};
                  if(method==="settings.setToolPermissions"){state.disabledTools=[...params.disabledTools];return {version:1,disabledTools:[...state.disabledTools]};}
                  throw new Error("unexpected "+method);
                }
                export async function getAiFeedbackSnapshot(){return {settings:{enabled:state.aiEnabled},records:[]};}
                export async function setAiFeedbackEnabled(enabled){state.calls.push({method:"setAiFeedback",enabled});state.aiEnabled=enabled;return {settings:{enabled},records:[]};}
                export async function getWebSearchSettings(){return {settings:{enabled:state.webEnabled}};}
                export async function setWebSearchSettings(patch){state.calls.push({method:"setWebSearch",patch});state.webEnabled=patch.enabled;return {settings:{enabled:patch.enabled}};}
              `,
        }));
      },
    },
  ],
});

const host = (node) => (typeof node.type === "string" ? node : null);
const text = (node) => (typeof node === "string" ? node : (node?.children?.map(text).join("") ?? ""));

function browserSettings() {
  return {
    enabled: true,
    panel: { openOnAgentUse: true, restoreTabs: true, saveLoginState: false, defaultProfileId: "temporary" },
    navigation: {
      homepage: "",
      maxTabs: 10,
      maxTabsPerSession: 3,
      navigationTimeoutMs: 30000,
      actionTimeoutMs: 10000,
      allowHttp: false,
      allowPrivateNetwork: false,
      networkIsolation: "strict",
    },
    automation: {
      enabled: true,
      defaultPermission: "ask",
      sensitiveActions: "always-ask",
      userTakeover: "cancel-agent-action",
      allowChannelSessions: false,
      showActionHighlight: true,
      allowAgentJavaScript: false,
    },
    downloads: { mode: "ask" },
    proxy: { mode: "system" },
    advancedBrowserMode: {
      enabled: false,
      persistence: "this-launch",
      identityMode: "chrome-compatible",
      customUserAgentValue: "",
      customUserAgentPlatform: "",
      customUserAgentFullVersion: "",
      certificateBypassDomains: [],
      maxRequestsPerTab: 500,
      maxBodyBytesPerTab: 10 * 1024 * 1024,
      maxPerHost: 20,
    },
  };
}

async function mount(t) {
  const dom = installDomTestEnvironment();
  api.state.disabledTools = [];
  api.state.failTools = false;
  api.state.aiEnabled = false;
  api.state.webEnabled = false;
  api.state.calls.length = 0;

  const bridgeCalls = { confirmations: [], updates: [], uiState: [], computerUseStops: 0 };
  const settings = browserSettings();
  const computerUseSettings = { version: 1, enabled: false, mode: "ask" };
  const bridge = {
    platform: "darwin",
    getUiState: async () => ({ managedProcessesEnabled: true, backgroundMode: true }),
    setUiState: async (patch) => {
      bridgeCalls.uiState.push(patch);
    },
    getManagedProcessCapability: async () => ({ ready: true, backend: "posix", helperProvenance: "release" }),
    computerUseGetState: async () => ({
      settings: computerUseSettings,
      capability: { ready: true, platform: "win32", arch: "x64" },
      snapshot: {
        revision: 0,
        enabled: computerUseSettings.enabled,
        mode: computerUseSettings.mode,
        ready: true,
        sessionPermissions: {},
        generatedAt: 0,
      },
    }),
    computerUseStopAll: async () => {
      bridgeCalls.computerUseStops += 1;
    },
    browserGetState: async () => ({
      settings: { settings, runtime: { advancedBrowserModeEnabled: false } },
      profiles: [],
      diagnostics: {},
    }),
    browserUpdateSettings: async (patch, proof) => {
      bridgeCalls.updates.push({ patch, proof });
      for (const key of ["automation", "navigation", "downloads", "advancedBrowserMode", "proxy", "panel"]) {
        if (patch[key]) Object.assign(settings[key], patch[key]);
      }
    },
    browserRequestConfirmation: async (...args) => {
      bridgeCalls.confirmations.push(args);
      return "proof-token";
    },
    selectDirectory: async () => null,
  };
  globalThis.window.piBridge = bridge;

  const navigations = [];
  let renderer;
  await act(async () => {
    renderer = create(
      createElement(PermissionsSettings, {
        platform: "darwin",
        onNavigateTab: (tab) => navigations.push(tab),
      }),
      {
        createNodeMock: () => ({
          getBoundingClientRect: () => ({ top: 100, left: 40, width: 180, bottom: 136 }),
          closest: () => null,
          contains: () => false,
          scrollIntoView: () => {},
          focus: () => {},
        }),
      },
    );
  });
  t.after(async () => {
    await act(async () => renderer.unmount());
    dom.restore();
  });
  return { renderer, navigations, bridgeCalls };
}

const buttons = (renderer) => renderer.root.findAll((node) => host(node)?.type === "button");
const switches = (renderer) => buttons(renderer).filter((node) => node.props.role === "switch");
const switchByLabel = (renderer, label) => switches(renderer).find((node) => node.props["aria-label"] === label);
const groupToggles = (renderer) =>
  buttons(renderer).filter(
    (node) =>
      node.props["aria-expanded"] !== undefined && /: .* (enabled|disabled)$/.test(node.props["aria-label"] ?? ""),
  );

test("local tool groups start collapsed and expand to individual switches with group master toggles", async (t) => {
  const { renderer } = await mount(t);
  const rendered = text(renderer.root);
  assert.match(rendered, /Local Agent tools/);
  assert.match(rendered, /7\/7 enabled/);
  assert.equal(groupToggles(renderer).length, 7);
  assert.ok(groupToggles(renderer).every((node) => node.props["aria-expanded"] === false));
  assert.doesNotMatch(rendered, /Enable Read/);

  // Expand Files (first group) and toggle the Read tool off.
  await act(async () => groupToggles(renderer)[0].props.onClick());
  assert.equal(groupToggles(renderer)[0].props["aria-expanded"], true);
  const readSwitch = switchByLabel(renderer, "Enable Read");
  assert.ok(readSwitch);
  assert.equal(readSwitch.props["aria-checked"], true);
  await act(async () => readSwitch.props.onClick());
  assert.deepEqual(api.state.disabledTools, ["read"]);
  assert.deepEqual(api.state.calls.at(-1), {
    method: "settings.setToolPermissions",
    params: { disabledTools: ["read"] },
  });
  assert.equal(switchByLabel(renderer, "Enable Read").props["aria-checked"], false);
  assert.match(text(renderer.root), /Partial/);
  assert.match(text(renderer.root), /1 disabled/);

  // The master switch reads ON for a mixed group (with the Partial label):
  // flipping it off disables every platform-applicable tool in the group,
  // and flipping it back on clears the whole group.
  const master = switchByLabel(renderer, "Enable Files tools");
  assert.ok(master);
  assert.equal(master.props["aria-checked"], true);
  await act(async () => master.props.onClick());
  assert.deepEqual(api.state.disabledTools, ["edit", "find", "grep", "ls", "read", "write"]);
  await act(async () => switchByLabel(renderer, "Enable Files tools").props.onClick());
  assert.deepEqual(api.state.disabledTools, []);

  // PowerShell is hidden off Windows; Bash is shown.
  await act(async () => groupToggles(renderer)[1].props.onClick());
  assert.ok(switchByLabel(renderer, "Enable Bash"));
  assert.equal(switchByLabel(renderer, "Enable PowerShell"), undefined);
  assert.ok(switchByLabel(renderer, "Enable process_start"));
});

test("a failed tool permission save rolls back and shows an alert", async (t) => {
  const { renderer } = await mount(t);
  await act(async () => groupToggles(renderer)[0].props.onClick());
  api.state.failTools = true;
  await act(async () => switchByLabel(renderer, "Enable Read").props.onClick());
  assert.equal(switchByLabel(renderer, "Enable Read").props["aria-checked"], true);
  assert.deepEqual(api.state.disabledTools, []);
  assert.match(text(renderer.root.findByProps({ role: "alert" })), /could not be saved/);
});

test("feature gates, browser controls, and external boundaries render with working jump buttons", async (t) => {
  const { renderer, navigations, bridgeCalls } = await mount(t);
  const rendered = text(renderer.root);
  for (const expected of [
    "Feature & runtime gates",
    "Enable Browser tools for Agent",
    "Agent control mode",
    "Allow Agent JavaScript",
    "Download policy",
    "Allow local development previews (HTTP and localhost)",
    "Enable managed background processes",
    "Enable Computer Use",
    "Control mode",
    "Stop Computer Use now",
    "Enable AI feedback mode",
    "Enable web search tools",
    "MCP tools",
    "External entry boundaries",
    "Messaging channels",
    "Peer devices",
    "External agents",
  ]) {
    assert.match(rendered, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }

  const jump = (label) => buttons(renderer).find((node) => node.props["aria-label"] === label);
  await act(async () => jump("Open Browser settings").props.onClick());
  await act(async () => jump("Open Search settings").props.onClick());
  await act(async () => jump("Open MCP settings").props.onClick());
  await act(async () => jump("Open Herdr settings").props.onClick());
  await act(async () => jump("Open Channels settings").props.onClick());
  await act(async () => jump("Open Devices settings").props.onClick());
  await act(async () => jump("Open External Agents settings").props.onClick());
  assert.deepEqual(navigations, ["browser", "search", "mcp", "herdr", "channels", "devices", "externalAgent"]);

  await act(async () => switchByLabel(renderer, "Enable AI feedback mode").props.onClick());
  assert.equal(api.state.aiEnabled, true);
  await act(async () => switchByLabel(renderer, "Enable web search tools").props.onClick());
  assert.equal(api.state.webEnabled, true);
  await act(async () => switchByLabel(renderer, "Enable managed background processes").props.onClick());
  assert.deepEqual(bridgeCalls.uiState.at(-1), { managedProcessesEnabled: false });
  await act(async () => switchByLabel(renderer, "Enable Computer Use").props.onClick());
  assert.deepEqual(bridgeCalls.uiState.at(-1), { computerUse: { version: 1, enabled: true, mode: "ask" } });
  const stopButton = buttons(renderer).find((node) => text(node) === "Stop all");
  assert.ok(stopButton);
  await act(async () => stopButton.props.onClick());
  assert.equal(bridgeCalls.computerUseStops, 1);
  await act(async () => switchByLabel(renderer, "Enable Browser tools for Agent").props.onClick());
  assert.deepEqual(bridgeCalls.updates.at(-1), { patch: { automation: { enabled: false } }, proof: undefined });
});

test("choosing Full trust goes through the browser confirmation proof flow", async (t) => {
  const { renderer, bridgeCalls } = await mount(t);
  const trigger = () =>
    renderer.root
      .findAll((node) => node.props["aria-haspopup"] === "listbox")
      .find((node) => text(node).includes("Ask every time"));
  assert.ok(trigger());
  await act(async () => trigger().props.onClick());
  const option = renderer.root
    .findAll((node) => node.type === "div" && node.props.role === "option")
    .find((node) => node.props.children.at(-1) === "Full trust");
  assert.ok(option);
  await act(async () => option.props.onClick());
  assert.equal(bridgeCalls.confirmations.length, 1);
  assert.equal(bridgeCalls.confirmations[0][0], "advanced-browser-mode");
  assert.equal(bridgeCalls.confirmations[0][1].automation.defaultPermission, "full-trust");
  assert.equal(bridgeCalls.confirmations[0][2], "en-US");
  assert.equal(bridgeCalls.updates.at(-1).proof, "proof-token");
  assert.equal(bridgeCalls.updates.at(-1).patch.advancedBrowserMode.enabled, true);
});
