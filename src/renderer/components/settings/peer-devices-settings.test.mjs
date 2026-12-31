/**
 * Settings → Devices: the page must show pinned peers with fingerprints, submit
 * a pairing code without exposing the peer plane write to the renderer, and
 * persist the machine-wide capability switches through the bridge.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { PeerDevicesSettings, api } = await importTestBundle("peer-devices-settings-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: 'export {PeerDevicesSettings} from "./PeerDevicesSettings.tsx";export * as api from "@/lib/api-client";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "@rc-component/qrcode"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "peer-devices-api",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/api-client$/ }, () => ({ path: "api", namespace: "peer-devices-test" }));
        build.onLoad({ filter: /.*/, namespace: "peer-devices-test" }, () => ({
          contents: `
            export const state = {
              calls: [],
              devices: [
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
              submitResult: { ok: true, peerHostId: "host-c" },
              syncPreview: {
                previewId: "preview-1",
                hostId: "host-b",
                expiresAt: Date.now() + 600000,
                categories: ["models", "modelPrefs", "appearance", "agentPrefs", "webSearch"],
                includeSecrets: true,
                secretCount: 2,
                models: { added: ["new-provider"], modified: [], removed: [], unchanged: 1 },
                modelPrefs: { changes: [{ field: "defaultModel", before: "old/model", after: "new/model" }] },
                appearance: { changes: [{ field: "theme", before: "light", after: "dark" }] },
                agentPrefs: { changes: [{ field: "defaultToolPreset", before: "default", after: "full" }] },
                webSearch: {
                  changes: [{ field: "providerId", before: "bing", after: "tavily" }],
                  secretCount: 1,
                },
                requiresRestart: true,
              },
            };
            export async function subscribe() { return () => {}; }
            export async function call(method, params) {
              state.calls.push({ method, params });
              if (method === "externalAgent.snapshot") {
                return { state: "disabled", port: 8789, url: "", enabled: false, token: "test-token" };
              }
              if (method === "externalAgent.setConfig" || method === "externalAgent.rotateToken") {
                return { state: "disabled", port: 8789, url: "", enabled: false, token: "test-token" };
              }
              if (method === "remote.peer.pair.list") {
                return {
                  devices: state.devices,
                  security: state.security,
                  sharedProjects: state.sharedProjects ?? [],
                };
              }
              if (method === "remote.pair.devices") {
                return { devices: state.phoneDevices ?? [] };
              }
              if (method === "remote.pair.create") {
                return { token: "phone-qr-token", expiresAt: Date.now() + 600000 };
              }
              if (method === "remote.peer.pair.create") {
                return { token: "abcdefghijklmnopqrstuvwxyz012345", expiresAt: Date.now() + 600000 };
              }
              if (method === "remote.peer.pair.submit") return state.submitResult;
              if (method === "remote.peer.pair.revoke") return { revoked: true };
              if (method === "remote.settings.authorize") return { expiresAt: Date.now() + 300000 };
              if (method === "remote.settings.pull") return { preview: state.syncPreview };
              if (method === "remote.settings.apply") {
                return { applied: true, requiresRestart: true, settingsChanged: true, appearanceChanged: true };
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

function nodeText(value) {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(nodeText).join("");
  if (value?.props?.children !== undefined) return nodeText(value.props.children);
  if (value?.children !== undefined) return nodeText(value.children);
  return "";
}

test("lists linked computers, pairs from a code, and saves global permissions", async (t) => {
  const dom = installDomTestEnvironment();
  const saved = [];
  const removed = [];
  const securityWrites = [];
  const devicePolicyWrites = [];
  const projectPolicyWrites = [];
  const uiStateWrites = [];
  api.state.sharedProjects = [{ projectId: "proj:alpha", name: "Alpha", roots: ["/srv/alpha"] }];
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  globalThis.window.piBridge = {
    getUiState: async () => ({
      remoteControl: { enabled: true, mode: "lan", relayUrl: "ws://127.0.0.1:8788/ws", lanPort: 8788, hostId: "h1" },
    }),
    setUiState: async (patch) => {
      uiStateWrites.push(patch);
    },
    getRemoteStatus: async () => ({ state: "ready" }),
    onRemoteStatus: () => () => {},
    getRelayServiceStatus: async () => ({ state: "running" }),
    onRelayServiceStatus: () => () => {},
    listLanAddresses: async () => [{ iface: "Wi-Fi", url: "ws://192.168.1.10:8788/ws", preferred: true }],
    reconnectRemote: async () => {},
    savePeerDevice: async (device) => {
      saved.push(device);
      return { peers: [] };
    },
    removePeerDevice: async (hostId) => {
      removed.push(hostId);
    },
    setPeerPlaneSecurity: async (security) => {
      securityWrites.push(security);
    },
    setPeerDevicePolicy: async (hostId, policy) => {
      devicePolicyWrites.push({ hostId, policy });
    },
    setPeerProjectPolicy: async (projectId, policy) => {
      projectPolicyWrites.push({ projectId, policy });
    },
  };

  let renderer;
  await act(async () => {
    renderer = create(createElement(PeerDevicesSettings), {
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

  const click = async (label) => {
    const button = renderer.root
      .findAll((node) => node.type === "button")
      .find((node) => nodeText(node).includes(label));
    assert.ok(button, `button ${label} not found`);
    await act(async () => {
      button.props.onClick();
      await flush();
    });
  };
  await click("Computers");

  const text = () => JSON.stringify(renderer.toJSON());
  assert.match(text(), /ZHF-VM/);
  assert.match(text(), /1111 2222 3333 4444 5555 6666 7777 8888/);
  assert.match(text(), /Connected/);
  assert.equal(
    api.state.calls.some((entry) => entry.method === "remote.peer.pair.list"),
    true,
  );

  // Entering a code asks the relay to bind, then pins the key reported for the
  // new peer — the renderer never writes peer-plane.json itself.
  await click("Enter pairing code");
  const input = renderer.root
    .findAll((node) => node.type === "input" && node.props.type !== "checkbox")
    .find((node) => String(node.props.placeholder ?? "").includes("pairing code"));
  assert.ok(input, "pairing code input not found");
  await act(async () => {
    input.props.onChange({ target: { value: "garbage code with spaces" } });
  });
  api.state.devices = [
    ...api.state.devices,
    {
      hostId: "host-c",
      label: "LAPTOP",
      online: true,
      fingerprint: "9999 8888 7777 6666 5555 4444 3333 2222",
      e2eePublicKey: "key-c",
      linked: false,
    },
  ];
  await click("Link");
  assert.deepEqual(
    api.state.calls.find((entry) => entry.method === "remote.peer.pair.submit"),
    { method: "remote.peer.pair.submit", params: { token: "garbagecodewithspaces" } },
  );
  assert.deepEqual(saved, [{ hostId: "host-c", e2eePublicKey: "key-c", label: "LAPTOP" }]);
  assert.match(text(), /Linked with LAPTOP/);

  // Capability controls are machine-wide (file write checkbox + command policy select) and go through main.
  const checkboxes = () => renderer.root.findAll((node) => node.type === "input" && node.props.type === "checkbox");
  assert.equal(checkboxes().length, 1);
  await act(async () => {
    checkboxes()[0].props.onChange({ target: { checked: false } });
    await flush();
  });
  assert.deepEqual(securityWrites.at(-1), {
    allowWrite: false,
    allowShell: true,
    requireShellApproval: true,
    allowSessionHistory: true,
    allowSessionWrite: true,
  });
  assert.equal(checkboxes()[0].props.checked, false);

  const selectByLabel = (ariaLabel) =>
    renderer.root.find(
      (node) =>
        node.type === "button" &&
        node.props["aria-haspopup"] === "listbox" &&
        (ariaLabel ? node.props["aria-label"] === ariaLabel : !node.props["aria-label"]),
    );
  const chooseOption = async (ariaLabel, label) => {
    await act(async () => {
      selectByLabel(ariaLabel).props.onClick();
      await flush();
    });
    const option = renderer.root
      .findAll((node) => node.type === "div" && node.props.role === "option")
      .find((node) => nodeText(node).includes(label));
    assert.ok(option, `option ${label} not found`);
    await act(async () => {
      option.props.onClick();
      await flush();
    });
  };

  await chooseOption(undefined, "Do not allow");
  assert.deepEqual(securityWrites.at(-1), {
    allowWrite: false,
    allowShell: false,
    requireShellApproval: true,
    allowSessionHistory: true,
    allowSessionWrite: true,
  });

  await chooseOption(undefined, "Run without asking");
  assert.deepEqual(securityWrites.at(-1), {
    allowWrite: false,
    allowShell: true,
    requireShellApproval: false,
    allowSessionHistory: true,
    allowSessionWrite: true,
  });

  // Per-device override calls setPeerDevicePolicy.
  await chooseOption("Run commands: ZHF-VM", "Run without asking");
  assert.deepEqual(devicePolicyWrites.at(-1), {
    hostId: "host-b",
    policy: { allow: { shell: true }, requireApproval: { shell: false } },
  });

  // Per-project override calls setPeerProjectPolicy.
  await chooseOption("Modify files: Alpha", "Read-only");
  assert.deepEqual(projectPolicyWrites.at(-1), {
    projectId: "proj:alpha",
    policy: { allow: { write: false } },
  });
  assert.equal(removed.length, 0);
});

test("sync dialog requires fingerprint confirmation, previews and applies", async (t) => {
  const dom = installDomTestEnvironment();
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  globalThis.window.piBridge = {
    getUiState: async () => ({
      remoteControl: { enabled: true, mode: "lan", relayUrl: "ws://127.0.0.1:8788/ws", lanPort: 8788, hostId: "h1" },
    }),
    setUiState: async () => {},
    getRemoteStatus: async () => ({ state: "ready" }),
    onRemoteStatus: () => () => {},
    getRelayServiceStatus: async () => ({ state: "running" }),
    onRelayServiceStatus: () => () => {},
    listLanAddresses: async () => [{ iface: "Wi-Fi", url: "ws://192.168.1.10:8788/ws", preferred: true }],
    reconnectRemote: async () => {},
    savePeerDevice: async () => {},
    removePeerDevice: async () => {},
    setPeerPlaneSecurity: async () => {},
    setPeerDevicePolicy: async () => {},
    setPeerProjectPolicy: async () => {},
  };
  api.state.calls.length = 0;

  let renderer;
  await act(async () => {
    renderer = create(createElement(PeerDevicesSettings), {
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

  const click = async (label) => {
    const button = renderer.root
      .findAll((node) => node.type === "button")
      .find((node) => nodeText(node).includes(label));
    assert.ok(button, `button ${label} not found`);
    await act(async () => {
      button.props.onClick();
      await flush();
    });
  };

  await click("Computers");
  await click("Sync settings");
  assert.match(JSON.stringify(renderer.toJSON()), /Source key fingerprint/);

  const previewButton = () =>
    renderer.root.findAll((node) => node.type === "button").find((node) => nodeText(node).includes("Preview"));
  assert.equal(previewButton()?.props.disabled, true);

  const checkboxes = renderer.root.findAll((node) => node.type === "input" && node.props.type === "checkbox");
  await act(async () => {
    checkboxes.at(-1).props.onChange({ target: { checked: true } });
    await flush();
  });
  assert.equal(previewButton()?.props.disabled, false);

  await click("Preview");
  const previewSnapshot = JSON.stringify(renderer.toJSON());
  assert.match(previewSnapshot, /new-provider/);
  assert.match(previewSnapshot, /old\/model/);
  assert.match(previewSnapshot, /Default tool preset/);
  assert.match(previewSnapshot, /Search provider/);
  assert.equal(
    api.state.calls.some(
      (entry) =>
        entry.method === "remote.settings.pull" &&
        entry.params.hostId === "host-b" &&
        entry.params.includeSecrets === true &&
        entry.params.categories.includes("agentPrefs") &&
        entry.params.categories.includes("webSearch"),
    ),
    true,
  );

  await click("Overwrite and apply");
  assert.equal(
    api.state.calls.some((entry) => entry.method === "remote.settings.apply" && entry.params.previewId === "preview-1"),
    true,
  );
  assert.match(JSON.stringify(renderer.toJSON()), /restart the app/i);
});

test("renders remote control and phone pairing card inside Devices settings", async (t) => {
  const dom = installDomTestEnvironment();
  const uiStateWrites = [];
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  globalThis.window.piBridge = {
    getUiState: async () => ({
      remoteControl: { enabled: false, mode: "lan", relayUrl: "ws://127.0.0.1:8788/ws", lanPort: 8788, hostId: "h1" },
    }),
    setUiState: async (patch) => {
      uiStateWrites.push(patch);
    },
    getRemoteStatus: async () => ({ state: "disabled" }),
    onRemoteStatus: () => () => {},
    getRelayServiceStatus: async () => ({ state: "idle" }),
    onRelayServiceStatus: () => () => {},
    listLanAddresses: async () => [{ iface: "Wi-Fi", url: "ws://192.168.1.10:8788/ws", preferred: true }],
    reconnectRemote: async () => {},
    savePeerDevice: async () => {},
    removePeerDevice: async () => {},
    setPeerPlaneSecurity: async () => {},
    setPeerDevicePolicy: async () => {},
    setPeerProjectPolicy: async () => {},
  };
  api.state.calls.length = 0;

  let renderer;
  await act(async () => {
    renderer = create(createElement(PeerDevicesSettings), {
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

  const snapshot = JSON.stringify(renderer.toJSON());
  assert.match(snapshot, /Remote access & relay/);
  assert.match(snapshot, /Add device/);
  // The external-agent card now lives on its own Settings tab (外部 Agent),
  // not on the Devices page.
  assert.doesNotMatch(snapshot, /External agent access \(MCP\)/);
  assert.equal(
    api.state.calls.some((entry) => entry.method.startsWith("externalAgent.")),
    false,
  );

  const remoteToggle = renderer.root.find(
    (node) =>
      node.type === "button" && node.props.role === "switch" && node.props["aria-label"] === "Enable remote control",
  );
  await act(async () => {
    remoteToggle.props.onClick();
    await flush();
  });
  assert.equal(uiStateWrites.length, 1);
  assert.equal(uiStateWrites[0].remoteControl.enabled, true);

  // Compact summary appears once enabled, and Edit expands the full Relay form.
  const enabledSnapshot = JSON.stringify(renderer.toJSON());
  assert.match(enabledSnapshot, /Copy address/);
  const editButton = renderer.root
    .findAll((node) => node.type === "button")
    .find((node) => nodeText(node).includes("Edit"));
  assert.ok(editButton);
  await act(async () => {
    editButton.props.onClick();
    await flush();
  });
  assert.match(JSON.stringify(renderer.toJSON()), /Collapse/);

  const addPhoneButton = renderer.root
    .findAll((node) => node.type === "button")
    .find((node) => nodeText(node).includes("Add device"));
  assert.ok(addPhoneButton);
  await act(async () => {
    addPhoneButton.props.onClick();
    await flush();
  });
  assert.equal(
    api.state.calls.some((entry) => entry.method === "remote.pair.create"),
    true,
  );
  assert.match(JSON.stringify(renderer.toJSON()), /Device pairing \(scan with phone\)/);
  assert.match(JSON.stringify(renderer.toJSON()), /Copy pairing payload/);

  // Switching to Computers preserves the generated phone QR when switching back.
  const computerTab = renderer.root
    .findAll((node) => node.type === "button")
    .find((node) => node.props.role === "tab" && nodeText(node).includes("Computers"));
  assert.ok(computerTab);
  await act(async () => {
    computerTab.props.onClick();
    await flush();
  });
  const computerSnapshot = JSON.stringify(renderer.toJSON());
  assert.match(computerSnapshot, /Enable remote control above and wait for the relay connection/);
  assert.doesNotMatch(computerSnapshot, /Copy pairing payload/);

  const phoneTab = renderer.root
    .findAll((node) => node.type === "button")
    .find((node) => node.props.role === "tab" && nodeText(node).includes("Phone"));
  assert.ok(phoneTab);
  await act(async () => {
    phoneTab.props.onClick();
    await flush();
  });
  assert.match(JSON.stringify(renderer.toJSON()), /Copy pairing payload/);
});

test("official account mode auto-links same-account devices and hides manual pairing", async (t) => {
  const dom = installDomTestEnvironment();
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  api.state.calls.length = 0;
  api.state.sharedProjects = [];
  api.state.devices = [
    {
      hostId: "host-b",
      label: "ZHF-VM",
      online: true,
      fingerprint: "1111 2222 3333 4444 5555 6666 7777 8888",
      e2eePublicKey: "key-b",
      linked: true,
    },
  ];
  const account = {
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
        deviceId: "host-b",
        role: "host",
        label: "ZHF-VM",
        online: true,
        e2eePublicKey: "key-b",
        createdAt: 1_700_000_000_000,
        isCurrentDevice: false,
      },
    ],
  };
  const removedAccounts = [];
  globalThis.window.piBridge = {
    getUiState: async () => ({
      remoteControl: {
        enabled: true,
        mode: "official",
        relayUrl: "ws://127.0.0.1:8788/ws",
        lanPort: 8788,
        hostId: "h1",
      },
    }),
    setUiState: async () => {},
    getRemoteStatus: async () => ({ state: "ready" }),
    onRemoteStatus: () => () => {},
    getRelayServiceStatus: async () => ({ state: "idle" }),
    onRelayServiceStatus: () => () => {},
    listLanAddresses: async () => [],
    reconnectRemote: async () => {},
    savePeerDevice: async () => {},
    removePeerDevice: async () => {},
    setPeerPlaneSecurity: async () => {},
    setPeerDevicePolicy: async () => {},
    setPeerProjectPolicy: async () => {},
    getAccountState: async () => structuredClone(account),
    onAccountStateChanged: () => () => {},
    accountRefreshDevices: async () => ({ ok: true, state: structuredClone(account) }),
    accountRemoveDevice: async (deviceId) => {
      removedAccounts.push(deviceId);
      account.devices = account.devices.filter((device) => device.deviceId !== deviceId);
      return { ok: true, state: structuredClone(account) };
    },
  };

  let renderer;
  await act(async () => {
    renderer = create(createElement(PeerDevicesSettings), {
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

  const click = async (label) => {
    const button = renderer.root
      .findAll((node) => node.type === "button")
      .find((node) => nodeText(node).includes(label));
    assert.ok(button, `button ${label} not found`);
    await act(async () => {
      button.props.onClick();
      await flush();
    });
  };
  const snapshot = () => JSON.stringify(renderer.toJSON());

  // The compact relay summary hides the panel until the user edits it.
  await click("Edit");
  assert.match(snapshot(), /Official account/);
  await click("Computers");

  const officialSnapshot = snapshot();
  assert.match(officialSnapshot, /Same-account devices/);
  assert.match(officialSnapshot, /connect automatically/);
  assert.match(officialSnapshot, /including API keys/);
  assert.match(officialSnapshot, /Account devices: 1/);
  assert.match(officialSnapshot, /ZHF-VM/);
  assert.match(officialSnapshot, /1111 2222 3333 4444 5555 6666 7777 8888/);
  assert.doesNotMatch(officialSnapshot, /Generate pairing code/);
  assert.doesNotMatch(officialSnapshot, /Enter pairing code/);
  assert.doesNotMatch(officialSnapshot, /Pair a computer/);
  assert.ok(
    renderer.root.find(
      (node) =>
        node.type === "button" &&
        node.props["aria-haspopup"] === "listbox" &&
        node.props["aria-label"] === "Run commands: ZHF-VM",
    ),
    "per-device command policy control not found",
  );

  await click("Revoke");
  assert.match(snapshot(), /Remove this device from your account\?/);
  await click("Remove");
  assert.deepEqual(removedAccounts, ["host-b"]);
  assert.match(snapshot(), /Removed from the account: ZHF-VM/);
});

test("custom relay mode points at the dedicated Account tab and keeps the relay editor", async (t) => {
  const dom = installDomTestEnvironment();
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  globalThis.window.piBridge = {
    getUiState: async () => ({
      remoteControl: {
        enabled: true,
        mode: "custom",
        relayUrl: "ws://82.156.168.149:8788/ws",
        lanPort: 8788,
        hostId: "h1",
      },
    }),
    setUiState: async () => {},
    getRemoteStatus: async () => ({ state: "ready" }),
    onRemoteStatus: () => () => {},
    getRelayServiceStatus: async () => ({ state: "stopped" }),
    onRelayServiceStatus: () => () => {},
    listLanAddresses: async () => [],
    reconnectRemote: async () => {},
    getAccountState: async () => ({ status: "logged_out", apiUrl: "", devices: [] }),
    onAccountStateChanged: () => () => {},
  };

  const opened = [];
  let renderer;
  await act(async () => {
    renderer = create(createElement(PeerDevicesSettings, { onOpenAccountTab: () => opened.push("account") }), {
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

  const snapshot = () => JSON.stringify(renderer.toJSON());
  const click = async (label) => {
    const button = renderer.root
      .findAll((node) => node.type === "button")
      .find((node) => nodeText(node).includes(label));
    assert.ok(button, `button ${label} not found`);
    await act(async () => {
      button.props.onClick();
      await flush();
    });
  };

  // Compact summary row still shows the custom relay address…
  const summary = snapshot();
  assert.match(summary, /Custom relay \(VPS etc\.\)/);
  assert.match(summary, /ws:\/\/82\.156\.168\.149:8788\/ws/);
  // …plus the pointer to the dedicated Account tab.
  assert.match(summary, /Sign in under Settings → Account to auto-link your devices without pairing codes\./);

  await click("Open Account settings");
  assert.deepEqual(opened, ["account"]);

  // "Edit" still expands the relay editor with its mode radios.
  await click("Edit");
  assert.equal(renderer.root.findAll((node) => node.type === "input" && node.props.type === "radio").length, 3);
  assert.match(snapshot(), /Official account \(auto-link same account\)/);
});
