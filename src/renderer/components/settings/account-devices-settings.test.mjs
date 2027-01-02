/**
 * Settings → 账号和设备: one page with a shared connection header (account
 * identity + session action, relay state + reconnect, the remote-control
 * master switch, the connection facts exactly once and the sign-in form
 * while signed out) above two flat tabs — Phone, Computers. The signed-in
 * danger zone closes the page; account devices are not listed separately
 * because both device panes already show them by type. The legacy `devices`
 * deep link opens the computer pane.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { AccountDevicesSettings, api } = await importTestBundle("account-devices-settings-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents:
      'export {AccountDevicesSettings} from "./AccountDevicesSettings.tsx";export * as api from "@/lib/api-client";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "@rc-component/qrcode"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "account-devices-api",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/api-client$/ }, () => ({ path: "api", namespace: "account-devices-test" }));
        build.onLoad({ filter: /.*/, namespace: "account-devices-test" }, () => ({
          contents: `
            export const state = {
              calls: [],
              peers: [
                {
                  hostId: "host-b",
                  label: "ZHF-VM",
                  online: true,
                  fingerprint: "1111 2222 3333 4444 5555 6666 7777 8888",
                  e2eePublicKey: "key-b",
                  linked: true,
                },
              ],
              security: {
                allowWrite: true,
                allowShell: true,
                requireShellApproval: true,
                allowSessionHistory: true,
                allowSessionWrite: true,
              },
              phoneDevices: [],
            };
            export async function subscribe() { return () => {}; }
            export async function call(method) {
              state.calls.push({ method });
              if (method === "remote.peer.pair.list") {
                return { devices: state.peers, security: state.security, sharedProjects: [] };
              }
              if (method === "remote.pair.devices") return { devices: state.phoneDevices };
              if (method === "remote.pair.create") {
                return { token: "phone-qr-token", expiresAt: Date.now() + 600000 };
              }
              throw new Error("unexpected " + method);
            }
          `,
        }));
      },
    },
  ],
});

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

function loggedOutState() {
  return { status: "logged_out", apiUrl: "", devices: [] };
}

function loggedInState() {
  return {
    status: "logged_in",
    apiUrl: "https://relay.infocloud.top",
    user: { id: "user-1", email: "user@example.com", emailVerified: true, createdAt: 1_700_000_000_000 },
    devices: [
      {
        deviceId: "host-b",
        role: "host",
        label: "ZHF-VM",
        online: true,
        createdAt: 1_700_000_000_000,
        isCurrentDevice: false,
      },
      { deviceId: "phone-1", role: "device", label: "Phone", online: false, createdAt: 1_700_000_000_000 },
    ],
  };
}

const CUSTOM_CONFIG = {
  enabled: true,
  mode: "custom",
  relayUrl: "ws://82.156.168.149:8788/ws",
  lanPort: 8788,
  name: "My-PC",
  hostId: "host-x",
};

const state = {
  account: loggedOutState(),
  remoteControl: CUSTOM_CONFIG,
  remoteStatus: { state: "ready" },
  relayStatus: { state: "idle" },
  patches: [],
  reconnects: 0,
  listeners: [],
};

function emit() {
  for (const listener of state.listeners) listener(structuredClone(state.account));
}

function installBridge() {
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  globalThis.window.setTimeout = globalThis.setTimeout;
  globalThis.window.clearTimeout = globalThis.clearTimeout;
  globalThis.window.piBridge = {
    getUiState: async () => ({ remoteControl: structuredClone(state.remoteControl) }),
    setUiState: async (patch) => {
      state.patches.push(structuredClone(patch));
      if (patch.remoteControl) state.remoteControl = structuredClone(patch.remoteControl);
    },
    getRemoteStatus: async () => structuredClone(state.remoteStatus),
    onRemoteStatus: () => () => {},
    getRelayServiceStatus: async () => structuredClone(state.relayStatus),
    onRelayServiceStatus: () => () => {},
    listLanAddresses: async () => [{ iface: "Wi-Fi", url: "ws://192.168.1.10:8788/ws", preferred: true }],
    reconnectRemote: async () => {
      state.reconnects += 1;
    },
    getAccountState: async () => structuredClone(state.account),
    onAccountStateChanged: (cb) => {
      state.listeners.push(cb);
      return () => {
        state.listeners = state.listeners.filter((listener) => listener !== cb);
      };
    },
    accountRefreshDevices: async () => ({ ok: true, state: structuredClone(state.account) }),
    accountLogout: async () => {
      state.account = loggedOutState();
      emit();
      return { ok: true, state: structuredClone(state.account) };
    },
    accountDelete: async () => {
      state.account = loggedOutState();
      emit();
      return { ok: true, state: structuredClone(state.account) };
    },
    savePeerDevice: async () => {},
    removePeerDevice: async () => {},
    setPeerPlaneSecurity: async () => {},
    setPeerDevicePolicy: async () => {},
    setPeerProjectPolicy: async () => {},
  };
}

async function mount(t, overrides = {}) {
  const dom = installDomTestEnvironment();
  state.account = structuredClone(overrides.account ?? loggedOutState());
  state.remoteControl = structuredClone(overrides.remoteControl ?? CUSTOM_CONFIG);
  state.remoteStatus = structuredClone(overrides.remoteStatus ?? { state: "ready" });
  state.relayStatus = structuredClone(overrides.relayStatus ?? { state: "idle" });
  state.patches.length = 0;
  state.reconnects = 0;
  state.listeners.length = 0;
  api.state.calls.length = 0;
  installBridge();
  let renderer;
  await act(async () => {
    renderer = create(createElement(AccountDevicesSettings, overrides.props ?? {}), {
      createNodeMock: () => ({
        getBoundingClientRect: () => ({ top: 100, left: 40, width: 220, bottom: 136 }),
        closest: () => null,
        contains: () => false,
        scrollIntoView: () => {},
        focus: () => {},
      }),
    });
    await flush();
  });
  t.after(async () => {
    await act(async () => renderer.unmount());
    delete globalThis.window.piBridge;
    dom.restore();
  });
  return renderer;
}

function nodeText(value) {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(nodeText).join("");
  if (value?.props?.children !== undefined) return nodeText(value.props.children);
  if (value?.children !== undefined) return nodeText(value.children);
  return "";
}

function strings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((entry) => strings(entry, out));
  else if (value?.children !== undefined) strings(value.children, out);
  return out;
}

function textCount(renderer, text) {
  return strings(renderer.toJSON()).filter((entry) => entry.trim() === text).length;
}

function snapshot(renderer) {
  return JSON.stringify(renderer.toJSON());
}

function button(renderer, label) {
  return renderer.root
    .findAll((node) => node.type === "button" && node.props.role !== "tab")
    .find((node) => nodeText(node).includes(label));
}

async function click(renderer, label) {
  const target = button(renderer, label);
  assert.ok(target, `button ${label} not found`);
  await act(async () => {
    target.props.onClick();
    await flush();
  });
}

function paneTabs(renderer) {
  return renderer.root.findAll(
    (node) =>
      node.type === "button" &&
      node.props.role === "tab" &&
      String(node.props.id ?? "").startsWith("settings-account-devices-tab-"),
  );
}

function authToggle(renderer) {
  return renderer.root
    .findAll((node) => node.type === "button")
    .find((node) => node.props["aria-controls"] === "settings-account-auth-form");
}

async function clickAuthToggle(renderer) {
  const toggle = authToggle(renderer);
  assert.ok(toggle, "header sign-in toggle not found");
  await act(async () => {
    toggle.props.onClick();
    await flush();
  });
}

test("the header owns identity, relay state and the connection facts exactly once", async (t) => {
  const renderer = await mount(t);
  const html = snapshot(renderer);

  // Account identity: signed out shows the sign-in prompt, not an email.
  assert.match(html, /Not signed in/);
  assert.match(html, /Sign in to link this computer automatically\./);
  assert.ok(authToggle(renderer), "signed-out header offers the sign-in toggle");
  assert.equal(authToggle(renderer).props["aria-expanded"], false);
  // The auth form stays collapsed until the toggle is used.
  assert.doesNotMatch(html, /Forgot password\?/);
  // Relay/connection facts.
  assert.match(html, /Connected/);
  assert.match(html, /Custom relay \(VPS etc\.\)/);
  assert.match(html, /ws:\/\/82\.156\.168\.149:8788\/ws/);
  assert.equal(textCount(renderer, "Connection mode"), 1);
  assert.equal(textCount(renderer, "Server"), 1);
  assert.equal(textCount(renderer, "This PC"), 1);
  assert.ok(button(renderer, "Copy address"));
  assert.ok(button(renderer, "Edit server"));

  // The removed account footer and the relay card's account link must be gone.
  assert.doesNotMatch(html, /Devices and sharing/);
  assert.doesNotMatch(html, /Open Account settings/);
  assert.doesNotMatch(html, /Sign in under Settings → Account/);
});

test("a signed-in header shows the identity, verified badge, sign-out and the official-mode banner", async (t) => {
  const renderer = await mount(t, { account: loggedInState() });
  const html = snapshot(renderer);

  assert.match(html, /Signed in/);
  assert.match(html, /Email verified/);
  assert.match(html, /pi-connection-avatar/);
  // Identity renders once, in the header.
  assert.equal(strings(renderer.toJSON()).filter((entry) => entry.includes("user@example.com")).length, 1);
  assert.ok(button(renderer, "Sign out"));
  assert.equal(authToggle(renderer), undefined);
  // Signed in on a custom relay: the header carries the official-mode switch.
  assert.match(html, /This computer is still on Custom relay \(VPS etc\.\)/);
  assert.ok(button(renderer, "Switch to official account mode and connect"));
  // Account devices are not listed separately anymore: both device panes
  // already show them by type, so no account device rows or count remain.
  assert.doesNotMatch(html, /pi-account-device-row/);
  assert.doesNotMatch(html, /1 of 2 devices online/);
  // The danger zone closes the page below the device panes.
  assert.match(html, /pi-account-danger-page/);
  assert.match(html, /Danger zone/);
  assert.ok(button(renderer, "Delete account"));

  // Switching to official mode flips remoteControl and drops the banner.
  await click(renderer, "Switch to official account mode and connect");
  await flush();
  assert.equal(state.patches.at(-1)?.remoteControl?.mode, "official");
  assert.doesNotMatch(snapshot(renderer), /Switch to official account mode and connect/);
});

test("the two flat tabs switch between both device lists, with the sign-in form in the header", async (t) => {
  const renderer = await mount(t);
  const tabs = paneTabs(renderer);
  assert.deepEqual(
    tabs.map((node) => nodeText(node).trim()),
    ["Phone", "Computers"],
  );
  assert.deepEqual(
    tabs.map((node) => node.props["aria-selected"]),
    [true, false],
  );
  // The default pane is Phone; the header auth form starts collapsed.
  assert.match(snapshot(renderer), /Add device/);
  assert.doesNotMatch(snapshot(renderer), /Forgot password\?/);
  await click(renderer, "Add device");
  assert.match(snapshot(renderer), /Copy pairing payload/);

  await act(async () => {
    tabs[1].props.onClick();
    await flush();
  });
  const computer = snapshot(renderer);
  assert.match(computer, /ZHF-VM/);
  assert.match(computer, /Linked computers: 1/);
  assert.doesNotMatch(computer, /Copy pairing payload/);
  assert.equal(
    api.state.calls.some((entry) => entry.method === "remote.peer.pair.list"),
    true,
  );

  // Pairing state lives in the page's shared hook, so the phone QR survives a
  // trip through another pane.
  await act(async () => {
    paneTabs(renderer)[0].props.onClick();
    await flush();
  });
  assert.match(snapshot(renderer), /Copy pairing payload/);

  // The header toggle expands the sign-in form above the tabs, and tab
  // switches keep it because it belongs to the header, not to a pane.
  await clickAuthToggle(renderer);
  assert.match(snapshot(renderer), /Forgot password\?/);
  assert.equal(authToggle(renderer).props["aria-expanded"], true);
  await act(async () => {
    paneTabs(renderer)[1].props.onClick();
    await flush();
  });
  assert.match(snapshot(renderer), /Forgot password\?/);
  await clickAuthToggle(renderer);
  assert.doesNotMatch(snapshot(renderer), /Forgot password\?/);
});

test("the legacy devices deep link opens the computer pane", async (t) => {
  const renderer = await mount(t, { props: { initialPane: "computer" } });
  const tabs = paneTabs(renderer);
  assert.deepEqual(
    tabs.map((node) => nodeText(node).trim()),
    ["Phone", "Computers"],
  );
  assert.deepEqual(
    tabs.map((node) => node.props["aria-selected"]),
    [false, true],
  );
  const html = snapshot(renderer);
  assert.match(html, /Linked computers: 1/);
  assert.doesNotMatch(html, /Forgot password\?/);
  // The shared header still identifies the page.
  assert.match(html, /Not signed in/);
  assert.match(html, /Sign in to link this computer automatically\./);
});

test("the header toggles remote control, reconnects and opens the relay editor", async (t) => {
  const renderer = await mount(t);
  await click(renderer, "Reconnect");
  assert.equal(state.reconnects, 1);

  const remoteToggle = renderer.root.find(
    (node) =>
      node.type === "button" && node.props.role === "switch" && node.props["aria-label"] === "Enable remote control",
  );
  assert.equal(remoteToggle.props["aria-checked"], true);
  await act(async () => {
    remoteToggle.props.onClick();
    await flush();
  });
  assert.equal(state.patches.length, 1);
  assert.equal(state.patches[0].remoteControl.enabled, false);

  await click(renderer, "Edit server");
  const editor = renderer.root.findAll((node) => node.type === "input" && node.props.type === "radio");
  assert.equal(editor.length, 3);
  // The compact summary/Collapse pair is gone; the header owns collapsing.
  assert.doesNotMatch(snapshot(renderer), /Collapse/);
});

test("the relay editor carries no second sign-in form; the header toggle owns it", async (t) => {
  const renderer = await mount(t, {
    remoteControl: { ...CUSTOM_CONFIG, mode: "official" },
  });
  await click(renderer, "Edit server");
  const html = snapshot(renderer);
  assert.match(html, /Sign in to link this computer automatically\./);
  // The relay editor offers mode radios only; the one sign-in form belongs
  // to the header toggle and starts collapsed.
  assert.doesNotMatch(html, /Forgot password\?/);
  await clickAuthToggle(renderer);
  assert.equal(strings(renderer.toJSON()).filter((entry) => entry.trim() === "Forgot password?").length, 1);
});

test("signing out from the header returns to the signed-out identity", async (t) => {
  const renderer = await mount(t, {
    account: loggedInState(),
    remoteControl: { ...CUSTOM_CONFIG, mode: "official" },
  });
  assert.equal(authToggle(renderer), undefined);
  await click(renderer, "Sign out");
  const html = snapshot(renderer);
  assert.match(html, /Not signed in/);
  assert.match(html, /Signed out\./);
  assert.ok(authToggle(renderer));
  assert.doesNotMatch(html, /pi-account-danger-page/);
});

test("the danger zone at the foot of the page keeps the password confirmation flow", async (t) => {
  const renderer = await mount(t, {
    account: loggedInState(),
    remoteControl: { ...CUSTOM_CONFIG, mode: "official" },
  });
  assert.match(snapshot(renderer), /pi-account-danger-page/);
  await click(renderer, "Delete account");
  assert.match(snapshot(renderer), /Enter your password to confirm/);
  const passwordInput = renderer.root
    .findAll((node) => node.type === "input")
    .find((node) => node.props.id === "official-account-delete-password");
  assert.ok(passwordInput, "delete password input not found");
  await act(async () => {
    passwordInput.props.onChange({ target: { value: "secretpassword" } });
    await flush();
  });
  await click(renderer, "Delete account permanently");
  assert.equal(state.account.status, "logged_out");
  assert.doesNotMatch(snapshot(renderer), /pi-account-danger-page/);
});
