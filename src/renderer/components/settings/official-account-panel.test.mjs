/**
 * Official account panel: sign in, register -> email verification, resend,
 * forgot/reset password, signed-in logout/delete, and action-error mapping.
 * The preload account API is mocked structurally so the panel exercises the
 * same optional-account bridge helper used at runtime.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment } from "../ui/dom-test-env.mjs";

const { OfficialAccountPanel } = await importTestBundle("official-account-panel-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: 'export {OfficialAccountPanel} from "./OfficialAccountPanel.tsx";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react"],
});

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

function nodeText(value) {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(nodeText).join("");
  if (value?.props?.children !== undefined) return nodeText(value.props.children);
  if (value?.children !== undefined) return nodeText(value.children);
  return "";
}

function loggedOutState() {
  return {
    status: "logged_out",
    apiUrl: "https://relay.example.com",
    devices: [],
  };
}

function loggedInState() {
  return {
    status: "logged_in",
    apiUrl: "https://relay.example.com",
    user: {
      id: "user-1",
      email: "user@example.com",
      emailVerified: true,
      createdAt: 1_700_000_000_000,
    },
    devices: [
      {
        deviceId: "host-1",
        role: "host",
        label: "WORKSTATION",
        online: true,
        createdAt: 1_700_000_000_000,
        isCurrentDevice: true,
      },
      {
        deviceId: "phone-1",
        role: "device",
        label: "Phone",
        online: false,
        createdAt: 1_700_000_000_000,
      },
    ],
  };
}

const state = {
  account: loggedOutState(),
  calls: [],
  listeners: [],
  loginError: null,
  registerError: null,
};

function emit() {
  for (const listener of state.listeners) listener(structuredClone(state.account));
}

function result(ok, code) {
  return {
    ok,
    ...(code ? { code } : {}),
    state: structuredClone(state.account),
  };
}

function installBridge() {
  globalThis.window.piBridge = {
    getAccountState: async () => structuredClone(state.account),
    accountRegister: async (input) => {
      state.calls.push({ method: "accountRegister", input });
      if (state.registerError) return result(false, state.registerError);
      state.account = {
        status: "needs_verification",
        apiUrl: input.apiUrl ?? "https://relay.example.com",
        pendingEmail: input.email,
        devices: [],
      };
      emit();
      return result(true);
    },
    accountVerifyEmail: async (input) => {
      state.calls.push({ method: "accountVerifyEmail", input });
      state.account = { ...state.account, status: "logged_out", pendingEmail: undefined };
      emit();
      return result(true);
    },
    accountResendVerification: async (input) => {
      state.calls.push({ method: "accountResendVerification", input });
      return result(true);
    },
    accountLogin: async (input) => {
      state.calls.push({ method: "accountLogin", input });
      if (state.loginError) return result(false, state.loginError);
      state.account = loggedInState();
      emit();
      return result(true);
    },
    accountLogout: async () => {
      state.calls.push({ method: "accountLogout" });
      state.account = loggedOutState();
      emit();
      return result(true);
    },
    accountForgotPassword: async (input) => {
      state.calls.push({ method: "accountForgotPassword", input });
      return result(true);
    },
    accountResetPassword: async (input) => {
      state.calls.push({ method: "accountResetPassword", input });
      return result(true);
    },
    accountRefreshDevices: async () => {
      state.calls.push({ method: "accountRefreshDevices" });
      return result(true);
    },
    accountDelete: async (password) => {
      state.calls.push({ method: "accountDelete", password });
      state.account = loggedOutState();
      emit();
      return result(true);
    },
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
  state.calls.length = 0;
  state.listeners.length = 0;
  state.loginError = overrides.loginError ?? null;
  state.registerError = overrides.registerError ?? null;
  installBridge();
  let renderer;
  await act(async () => {
    renderer = create(createElement(OfficialAccountPanel), {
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

function input(renderer, matcher) {
  return renderer.root
    .findAll((node) => node.type === "input")
    .find(
      (node) =>
        (matcher.id && node.props.id === matcher.id) ||
        (matcher.placeholder && String(node.props.placeholder ?? "").includes(matcher.placeholder)),
    );
}

async function type(renderer, matcher, value) {
  const target = input(renderer, matcher);
  assert.ok(target, `input ${JSON.stringify(matcher)} not found`);
  await act(async () => {
    target.props.onChange({ target: { value } });
    await flush();
  });
}

function snapshot(renderer) {
  return JSON.stringify(renderer.toJSON());
}

test("signs in, shows the signed-in device summary, and signs out", async (t) => {
  const renderer = await mount(t);
  assert.match(snapshot(renderer), /Official account/);
  assert.match(snapshot(renderer), /Forgot password\?/);

  await type(renderer, { id: "official-account-email" }, "user@example.com");
  await type(renderer, { id: "official-account-password" }, "secretpassword");
  await click(renderer, "Sign in", "primary");

  assert.deepEqual(state.calls.at(-1), {
    method: "accountLogin",
    input: { email: "user@example.com", password: "secretpassword", apiUrl: undefined },
  });
  const signedIn = snapshot(renderer);
  assert.match(signedIn, /user@example\.com/);
  assert.match(signedIn, /Email verified/);
  assert.match(signedIn, /1 of 2 devices online/);
  assert.match(signedIn, /https:\/\/relay\.example\.com/);

  await click(renderer, "Sign out");
  assert.equal(state.calls.at(-1).method, "accountLogout");
  assert.match(snapshot(renderer), /Signed out\./);
  assert.match(snapshot(renderer), /Sign in/);
});

test("registers, moves to email verification, resends and verifies a token", async (t) => {
  const renderer = await mount(t);
  await click(renderer, "Register");
  await type(renderer, { id: "official-account-email" }, "new@example.com");
  await type(renderer, { id: "official-account-password" }, "longenough");
  await type(renderer, { id: "official-account-confirm-password" }, "longenough");
  await click(renderer, "Create account", "primary");

  assert.deepEqual(state.calls.at(-1), {
    method: "accountRegister",
    input: { email: "new@example.com", password: "longenough", apiUrl: undefined },
  });
  const verifying = snapshot(renderer);
  assert.match(verifying, /Verify your email/);
  assert.match(verifying, /new@example\.com/);
  assert.match(verifying, /Resend verification email/);

  await click(renderer, "Resend verification email");
  assert.deepEqual(state.calls.at(-1), {
    method: "accountResendVerification",
    input: { email: "new@example.com", apiUrl: undefined },
  });
  assert.match(snapshot(renderer), /Verification email sent\./);

  await type(renderer, { id: "official-account-verify-token" }, "verify-token-123");
  await click(renderer, "Verify", "primary");
  assert.deepEqual(state.calls.at(-1), {
    method: "accountVerifyEmail",
    input: { token: "verify-token-123", apiUrl: undefined },
  });
  assert.match(snapshot(renderer), /Email verified\. You can sign in now\./);
});

test("sends a reset link, resets the password, then returns to sign in", async (t) => {
  const renderer = await mount(t);
  await click(renderer, "Forgot password?");
  assert.match(snapshot(renderer), /Reset your password/);
  await type(renderer, { id: "official-account-forgot-email" }, "user@example.com");
  await click(renderer, "Send reset link", "primary");
  assert.deepEqual(state.calls.at(-1), {
    method: "accountForgotPassword",
    input: { email: "user@example.com", apiUrl: undefined },
  });
  assert.match(snapshot(renderer), /reset link is on its way/);

  await type(renderer, { id: "official-account-reset-token" }, "reset-token-123");
  await type(renderer, { id: "official-account-new-password" }, "brandnewpass");
  await type(renderer, { id: "official-account-confirm-new-password" }, "brandnewpass");
  await click(renderer, "Reset password", "primary");
  assert.deepEqual(state.calls.at(-1), {
    method: "accountResetPassword",
    input: { token: "reset-token-123", newPassword: "brandnewpass", apiUrl: undefined },
  });
  assert.match(snapshot(renderer), /Password reset\. Sign in with your new password\./);
});

test("deleting a signed-in account requires the password", async (t) => {
  const renderer = await mount(t, { account: loggedInState() });
  await click(renderer, "Delete account");
  assert.match(snapshot(renderer), /Enter your password to confirm/);

  await click(renderer, "Delete account permanently", "danger");
  assert.equal(
    state.calls.some((entry) => entry.method === "accountDelete"),
    false,
  );
  assert.match(snapshot(renderer), /Enter your password\./);

  await type(renderer, { id: "official-account-delete-password" }, "secretpassword");
  await click(renderer, "Delete account permanently", "danger");
  assert.deepEqual(state.calls.at(-1), { method: "accountDelete", password: "secretpassword" });
  assert.match(snapshot(renderer), /Account deleted\./);
});

test("keeps one inline title in card layout and a full-width primary action", async (t) => {
  const renderer = await mount(t);
  const headings = renderer.root.findAll(
    (node) => ["h1", "h2", "h3"].includes(node.type) && nodeText(node).trim() === "Official account",
  );
  assert.equal(headings.length, 1);

  const cards = renderer.root.findAll(
    (node) =>
      typeof node.type === "string" &&
      String(node.props.className ?? "")
        .split(/\s+/)
        .includes("pi-account-card"),
  );
  assert.equal(cards.length, 1);
  assert.equal(cards[0].props["data-layout"], "card");

  const cta = button(renderer, "Sign in", "primary");
  assert.ok(cta);
  assert.ok(String(cta.props.className).split(/\s+/).includes("pi-account-cta"));
});

test("the signed-in summary shows the identity, a verified pill and a quiet danger zone", async (t) => {
  const renderer = await mount(t, { account: loggedInState() });
  const json = snapshot(renderer);

  assert.match(json, /pi-account-avatar/);
  assert.match(json, /pi-account-pill/);
  assert.match(json, /Email verified/);
  // Device totals stay readable: online / total instead of a bare count.
  assert.match(json, /1 of 2 devices online/);
  // Card layout keeps the summary rows; the full-width device list is page-only.
  assert.doesNotMatch(json, /pi-account-device-row/);
  assert.doesNotMatch(json, /pi-account-danger-page/);

  // The danger zone stays collapsed until the delete toggle is used.
  assert.match(json, /Danger zone/);
  assert.equal(button(renderer, "Delete account permanently"), undefined);
  await click(renderer, "Delete account");
  assert.match(snapshot(renderer), /pi-account-danger/);
  assert.ok(button(renderer, "Delete account permanently", "danger"));
  assert.ok(button(renderer, "Cancel"));
});

test("maps action error codes to inline messages and switches to verification", async (t) => {
  const renderer = await mount(t, { loginError: "invalid_credentials" });
  await type(renderer, { id: "official-account-email" }, "user@example.com");
  await type(renderer, { id: "official-account-password" }, "wrongpassword");
  await click(renderer, "Sign in", "primary");
  assert.match(snapshot(renderer), /Incorrect email or password\./);

  state.loginError = "email_not_verified";
  await click(renderer, "Sign in", "primary");
  assert.match(snapshot(renderer), /Verify your email/);

  await click(renderer, "Back to sign in");
  state.registerError = "email_exists";
  await click(renderer, "Register");
  await type(renderer, { id: "official-account-email" }, "existing@example.com");
  await type(renderer, { id: "official-account-password" }, "longenough");
  await type(renderer, { id: "official-account-confirm-password" }, "longenough");
  await click(renderer, "Create account", "primary");
  assert.match(snapshot(renderer), /An account with this email already exists\./);
});
