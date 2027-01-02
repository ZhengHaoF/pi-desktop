/**
 * Standalone account page composition: it must render the sign-in/register
 * panel whatever `remoteControl.mode` currently is, and the explicit switch
 * (plus the post-sign-in switch) must flip `remoteControl` to official mode
 * while keeping the lan/custom fallback settings intact. Identity and
 * connection facts belong to the merged page header, never here; the
 * signed-in page keeps only sign-out and the danger zone (no device list).
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment } from "../ui/dom-test-env.mjs";

const { AccountSettingsPage } = await importTestBundle("account-settings-page-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: 'export {AccountSettingsPage} from "./OfficialAccountPanel.tsx";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react"],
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
        deviceId: "host-1",
        role: "host",
        label: "WORKSTATION",
        online: true,
        createdAt: 1_700_000_000_000,
        isCurrentDevice: true,
      },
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
  patches: [],
  calls: [],
  listeners: [],
};

function emit() {
  for (const listener of state.listeners) listener(structuredClone(state.account));
}

function installBridge() {
  globalThis.window.piBridge = {
    getUiState: async () => ({ remoteControl: structuredClone(state.remoteControl) }),
    setUiState: async (patch) => {
      state.patches.push(structuredClone(patch));
      if (patch.remoteControl) state.remoteControl = structuredClone(patch.remoteControl);
    },
    getAccountState: async () => structuredClone(state.account),
    accountLogin: async (input) => {
      state.calls.push({ method: "accountLogin", input });
      state.account = loggedInState();
      emit();
      return { ok: true, state: structuredClone(state.account) };
    },
    accountRefreshDevices: async () => ({ ok: true, state: structuredClone(state.account) }),
    accountLogout: async () => {
      state.account = loggedOutState();
      emit();
      return { ok: true, state: structuredClone(state.account) };
    },
    accountDelete: async () => ({ ok: true, state: structuredClone(state.account) }),
    onAccountStateChanged: (cb) => {
      state.listeners.push(cb);
      return () => {
        state.listeners = state.listeners.filter((listener) => listener !== cb);
      };
    },
  };
}

async function mount(t, overrides = {}) {
  const dom = installDomTestEnvironment();
  state.account = structuredClone(overrides.account ?? loggedOutState());
  state.remoteControl = structuredClone(overrides.remoteControl ?? CUSTOM_CONFIG);
  state.patches.length = 0;
  state.calls.length = 0;
  state.listeners.length = 0;
  installBridge();
  let renderer;
  await act(async () => {
    renderer = create(createElement(AccountSettingsPage, overrides.props ?? {}), {
      createNodeMock: () => ({
        getBoundingClientRect: () => ({ top: 100, left: 40, width: 220, bottom: 136 }),
        closest: () => null,
        contains: () => false,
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

function snapshot(renderer) {
  return JSON.stringify(renderer.toJSON());
}

function button(renderer, label, variant) {
  return renderer.root
    .findAll((node) => node.type === "button")
    .find(
      (node) =>
        nodeText(node).includes(label) &&
        (!variant || String(node.props.className ?? "").includes(`pi-btn-${variant}`)),
    );
}

async function click(renderer, label, variant) {
  const target = button(renderer, label, variant);
  assert.ok(target, `button ${label}${variant ? ` (${variant})` : ""} not found`);
  await act(async () => {
    target.props.onClick();
    await flush();
  });
}

async function type(renderer, id, value) {
  const target = renderer.root.findAll((node) => node.type === "input").find((node) => node.props.id === id);
  assert.ok(target, `input ${id} not found`);
  await act(async () => {
    target.props.onChange({ target: { value } });
    await flush();
  });
}

test("shows the sign-in panel even while remote control is custom", async (t) => {
  const renderer = await mount(t);
  const html = snapshot(renderer);

  assert.match(html, /Official account/);
  assert.match(html, /Sign in/);
  assert.match(html, /Forgot password\?/);
  assert.match(html, /Signing in switches this computer to official account mode automatically\./);
  // Connection facts render once, in the merged page header (not here).
  assert.doesNotMatch(html, /Connection mode/);
  assert.doesNotMatch(html, /Custom relay \(VPS etc\.\)/);

  // Nothing is written to uiState before the user acts.
  assert.equal(state.patches.length, 0);
});

test("signing in flips remoteControl to official mode and keeps the lan/custom fallback", async (t) => {
  const renderer = await mount(t);
  await type(renderer, "official-account-email", "user@example.com");
  await type(renderer, "official-account-password", "secretpassword");
  await click(renderer, "Sign in", "primary");

  assert.deepEqual(state.calls.at(-1), {
    method: "accountLogin",
    input: { email: "user@example.com", password: "secretpassword", apiUrl: undefined },
  });
  assert.equal(state.patches.length, 1);
  assert.deepEqual(state.patches[0], {
    remoteControl: {
      enabled: true,
      mode: "official",
      // The custom relay target survives, so switching back is lossless.
      relayUrl: "ws://82.156.168.149:8788/ws",
      lanPort: 8788,
      name: "My-PC",
      hostId: "host-x",
    },
  });

  const html = snapshot(renderer);
  assert.match(html, /Official account mode is on\./);
  // Signed in: identity stays in the merged header; the standalone page only
  // keeps sign-out and the danger zone, with no device list.
  assert.doesNotMatch(html, /1 of 1 devices online/);
  assert.doesNotMatch(html, /user@example\.com/);
  assert.ok(button(renderer, "Sign out"));
  assert.equal(byClass(renderer, "pi-account-danger-page").length, 1);
  assert.equal(button(renderer, "Switch to official account mode and connect"), undefined);
});

test("a signed-in account on lan mode offers the explicit official-mode switch", async (t) => {
  let refreshed = 0;
  const renderer = await mount(t, {
    account: loggedInState(),
    remoteControl: { enabled: false, mode: "lan", relayUrl: "ws://127.0.0.1:8788/ws", lanPort: 9000, name: "Desk" },
    props: { onRemoteControlChanged: () => (refreshed += 1) },
  });

  assert.match(snapshot(renderer), /LAN \(built-in relay\)/);
  assert.match(snapshot(renderer), /This computer is still on LAN \(built-in relay\)/);

  await click(renderer, "Switch to official account mode and connect", "primary");

  assert.deepEqual(state.patches.at(-1), {
    remoteControl: {
      enabled: true,
      mode: "official",
      relayUrl: "ws://127.0.0.1:8788/ws",
      lanPort: 9000,
      name: "Desk",
    },
  });
  assert.match(snapshot(renderer), /Official account mode is on\./);
  // The merged page header refreshes its connection facts from this signal.
  assert.equal(refreshed, 1);
});

test("signing out keeps the official-mode notice out of the way and returns to sign in", async (t) => {
  const renderer = await mount(t, { account: loggedInState(), remoteControl: { ...CUSTOM_CONFIG, mode: "official" } });
  await click(renderer, "Sign out");
  assert.match(snapshot(renderer), /Sign in/);
  assert.doesNotMatch(snapshot(renderer), /Official account mode is on/);
});

function byClass(renderer, className) {
  return renderer.root.findAll(
    (node) =>
      typeof node.type === "string" &&
      String(node.props.className ?? "")
        .split(/\s+/)
        .includes(className),
  );
}

test("the account pane renders one auth card without repeating the header facts", async (t) => {
  const renderer = await mount(t);

  const cards = byClass(renderer, "pi-account-card");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].props["data-layout"], "page");

  // No page-level title, footer meta row or cross-link to the devices page:
  // identity and connection facts render once in the merged header.
  const headings = renderer.root.findAll((node) => ["h1", "h2"].includes(node.type));
  assert.equal(headings.length, 0);
  assert.equal(byClass(renderer, "pi-account-meta").length, 0);
  assert.equal(byClass(renderer, "pi-account-rows").length, 0);

  const html = snapshot(renderer);
  assert.doesNotMatch(html, /Connection mode/);
  assert.doesNotMatch(html, /Devices and sharing/);
  assert.equal(button(renderer, "Devices and sharing →"), undefined);
});

test("the sign-in form uses the segmented switch and a full-width primary action", async (t) => {
  const renderer = await mount(t);

  const segmented = byClass(renderer, "pi-account-segmented");
  assert.equal(segmented.length, 1);
  const segments = segmented[0].findAll((node) => node.type === "button");
  assert.deepEqual(
    segments.map((node) => nodeText(node).trim()),
    ["Sign in", "Register"],
  );
  assert.deepEqual(
    segments.map((node) => node.props["aria-pressed"]),
    [true, false],
  );

  const cta = button(renderer, "Sign in", "primary");
  assert.ok(cta);
  assert.ok(String(cta.props.className).split(/\s+/).includes("pi-account-cta"));

  // Forgot-password + advanced disclosure are flush quiet links, not padded buttons.
  const forgot = button(renderer, "Forgot password?");
  const advanced = button(renderer, "Advanced: Server URL");
  assert.ok(forgot && advanced);
  assert.ok(String(forgot.props.className).split(/\s+/).includes("pi-account-quiet-link"));
  assert.ok(String(advanced.props.className).split(/\s+/).includes("pi-account-disclosure"));
  assert.equal(advanced.props["aria-expanded"], false);
  assert.match(String(advanced.props.className), /pi-account-quiet-link/);
});

test("the signed-in standalone page keeps sign-out and the full-width danger zone, with no device list", async (t) => {
  const renderer = await mount(t, {
    account: loggedInState(),
    remoteControl: { ...CUSTOM_CONFIG, mode: "official" },
  });

  // No card shell and no account device list once signed in.
  assert.equal(byClass(renderer, "pi-account-card").length, 0);
  assert.equal(byClass(renderer, "pi-account-device-row").length, 0);
  assert.equal(button(renderer, "Refresh devices"), undefined);

  const html = snapshot(renderer);
  assert.doesNotMatch(html, /Account devices/);
  assert.doesNotMatch(html, /1 of 1 devices online/);
  assert.doesNotMatch(html, /WORKSTATION/);
  assert.ok(button(renderer, "Sign out"));
  // Identity still belongs to the merged header, not this page.
  assert.doesNotMatch(html, /user@example\.com/);

  // Danger zone is the full-width page variant; expanding keeps the flow.
  assert.equal(byClass(renderer, "pi-account-danger-page").length, 1);
  await click(renderer, "Delete account");
  assert.match(snapshot(renderer), /Enter your password to confirm/);
  assert.ok(button(renderer, "Delete account permanently", "danger"));
});

test("a signed-in account with no devices still shows sign-out and the danger zone, with no invented rows", async (t) => {
  const renderer = await mount(t, {
    account: { ...loggedInState(), devices: [] },
    remoteControl: { ...CUSTOM_CONFIG, mode: "official" },
  });

  assert.doesNotMatch(snapshot(renderer), /0 of 0 devices online/);
  assert.equal(byClass(renderer, "pi-account-device-list").length, 0);
  assert.equal(byClass(renderer, "pi-account-device-row").length, 0);
  assert.ok(button(renderer, "Sign out"));
  assert.equal(byClass(renderer, "pi-account-danger-page").length, 1);
});
