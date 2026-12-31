/**
 * Settings → 账号: the standalone official-account page must render the
 * sign-in/register panel whatever `remoteControl.mode` currently is, and the
 * explicit switch (plus the post-sign-in switch) must flip `remoteControl` to
 * official mode while keeping the lan/custom fallback settings intact.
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

test("shows the sign-in panel and current mode even while remote control is custom", async (t) => {
  const renderer = await mount(t);
  const html = snapshot(renderer);

  assert.match(html, /Official account/);
  assert.match(html, /Sign in/);
  assert.match(html, /Forgot password\?/);
  // Header badge + official server URL, both independent of the relay mode.
  assert.match(html, /Connection mode/);
  assert.match(html, /Custom relay \(VPS etc\.\)/);
  assert.match(html, /https:\/\/relay\.infocloud\.top/);
  assert.match(html, /Signing in switches this computer to official account mode automatically\./);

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
  assert.match(html, /user@example\.com/);
  assert.equal(button(renderer, "Switch to official account mode and connect"), undefined);
});

test("a signed-in account on lan mode offers the explicit official-mode switch", async (t) => {
  const renderer = await mount(t, {
    account: loggedInState(),
    remoteControl: { enabled: false, mode: "lan", relayUrl: "ws://127.0.0.1:8788/ws", lanPort: 9000, name: "Desk" },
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
});

test("signing out keeps the official-mode notice out of the way and returns to sign in", async (t) => {
  const renderer = await mount(t, { account: loggedInState(), remoteControl: { ...CUSTOM_CONFIG, mode: "official" } });
  await click(renderer, "Sign out");
  assert.match(snapshot(renderer), /Sign in/);
  assert.match(snapshot(renderer), /Official account \(auto-link same account\)/);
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

test("the page shows one title, one constrained auth card and a calm footer meta row", async (t) => {
  let openedDevices = 0;
  const renderer = await mount(t, { props: { onOpenDevicesTab: () => (openedDevices += 1) } });

  // No duplicate 官方账号 heading: only the page header owns the title.
  const headings = renderer.root.findAll(
    (node) => ["h1", "h2", "h3"].includes(node.type) && nodeText(node).trim() === "Official account",
  );
  assert.equal(headings.length, 1);

  const cards = byClass(renderer, "pi-account-card");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].props["data-layout"], "page");

  // The two clunky mode/server pills above the form are gone; the same facts
  // now live in the muted footer row below the card, next to the devices link.
  const meta = byClass(renderer, "pi-account-meta");
  assert.equal(meta.length, 1);
  assert.match(nodeText(meta[0]), /Connection mode/);
  assert.match(nodeText(meta[0]), /Custom relay \(VPS etc\.\)/);
  assert.match(nodeText(meta[0]), /https:\/\/relay\.infocloud\.top/);
  assert.equal(byClass(renderer, "pi-account-meta-line").length, 2);

  await click(renderer, "Devices and sharing →");
  assert.equal(openedDevices, 1);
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
