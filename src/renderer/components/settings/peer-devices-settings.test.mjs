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
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents: 'export {PeerDevicesSettings} from "./PeerDevicesSettings.tsx";export * as api from "@/lib/api-client";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react"],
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
                categories: ["models", "modelPrefs", "appearance"],
                includeSecrets: true,
                secretCount: 1,
                models: { added: ["new-provider"], modified: [], removed: [], unchanged: 1 },
                modelPrefs: { changes: [{ field: "defaultModel", before: "old/model", after: "new/model" }] },
                appearance: { changes: [{ field: "theme", before: "light", after: "dark" }] },
                requiresRestart: true,
              },
            };
            export async function call(method, params) {
              state.calls.push({ method, params });
              if (method === "remote.peer.pair.list") {
                return { devices: state.devices, security: state.security };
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

test("lists linked computers, pairs from a code, and saves global permissions", async (t) => {
  const dom = installDomTestEnvironment();
  const saved = [];
  const removed = [];
  const securityWrites = [];
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  globalThis.window.piBridge = {
    getRemoteStatus: async () => ({ state: "ready" }),
    onRemoteStatus: () => () => {},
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
  };

  let renderer;
  await act(async () => {
    renderer = create(createElement(PeerDevicesSettings));
    await flush();
  });
  t.after(async () => {
    await act(async () => renderer.unmount());
    delete globalThis.window.piBridge;
    dom.restore();
  });

  const text = () => JSON.stringify(renderer.toJSON());
  assert.match(text(), /ZHF-VM/);
  assert.match(text(), /1111 2222 3333 4444 5555 6666 7777 8888/);
  assert.match(text(), /Connected/);
  assert.equal(api.state.calls[0].method, "remote.peer.pair.list");

  // Entering a code asks the relay to bind, then pins the key reported for the
  // new peer — the renderer never writes peer-plane.json itself.
  const click = async (label) => {
    const button = renderer.root
      .findAll((node) => node.type === "button")
      .find((node) => JSON.stringify(node.props.children).includes(label));
    assert.ok(button, `button ${label} not found`);
    await act(async () => {
      button.props.onClick();
      await flush();
    });
  };
  await click("Enter pairing code");
  const input = renderer.root.findAll((node) => node.type === "input" && node.props.type !== "checkbox")[0];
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

  // Capability switches are machine-wide and go through main, not api call.
  const checkboxes = () => renderer.root.findAll((node) => node.type === "input" && node.props.type === "checkbox");
  assert.equal(checkboxes().length, 5);
  await act(async () => {
    checkboxes()[1].props.onChange({ target: { checked: false } });
    await flush();
  });
  assert.deepEqual(securityWrites.at(-1), {
    allowWrite: true,
    allowShell: false,
    requireShellApproval: true,
    allowSessionHistory: true,
    allowSessionWrite: true,
  });
  assert.equal(checkboxes()[1].props.checked, false);
  assert.equal(checkboxes()[2].props.disabled, true);
  await act(async () => {
    checkboxes()[3].props.onChange({ target: { checked: false } });
    await flush();
  });
  assert.deepEqual(securityWrites.at(-1), {
    allowWrite: true,
    allowShell: false,
    requireShellApproval: true,
    allowSessionHistory: false,
    allowSessionWrite: true,
  });
  assert.equal(checkboxes()[4].props.disabled, true);
  assert.equal(removed.length, 0);
});

test("sync dialog requires fingerprint confirmation, previews and applies", async (t) => {
  const dom = installDomTestEnvironment();
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  globalThis.window.piBridge = {
    getRemoteStatus: async () => ({ state: "ready" }),
    onRemoteStatus: () => () => {},
    savePeerDevice: async () => {},
    removePeerDevice: async () => {},
    setPeerPlaneSecurity: async () => {},
  };
  api.state.calls.length = 0;

  let renderer;
  await act(async () => {
    renderer = create(createElement(PeerDevicesSettings));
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
      .find((node) => JSON.stringify(node.props.children).includes(label));
    assert.ok(button, `button ${label} not found`);
    await act(async () => {
      button.props.onClick();
      await flush();
    });
  };

  await click("Sync settings");
  assert.match(JSON.stringify(renderer.toJSON()), /Source key fingerprint/);

  const previewButton = () =>
    renderer.root
      .findAll((node) => node.type === "button")
      .find((node) => JSON.stringify(node.props.children).includes("Preview"));
  assert.equal(previewButton()?.props.disabled, true);

  const checkboxes = renderer.root.findAll((node) => node.type === "input" && node.props.type === "checkbox");
  await act(async () => {
    checkboxes.at(-1).props.onChange({ target: { checked: true } });
    await flush();
  });
  assert.equal(previewButton()?.props.disabled, false);

  await click("Preview");
  assert.match(JSON.stringify(renderer.toJSON()), /new-provider/);
  assert.match(JSON.stringify(renderer.toJSON()), /old\/model/);
  assert.equal(
    api.state.calls.some(
      (entry) =>
        entry.method === "remote.settings.pull" &&
        entry.params.hostId === "host-b" &&
        entry.params.includeSecrets === true,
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
