/**
 * External-agent settings card: defaults to disabled with the token hidden,
 * toggling/port application go through externalAgent.setConfig, live status
 * arrives over the externalAgent.status stream, copy goes through the shared
 * clipboard helper, and token rotation requires the shared confirm dialog.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { ExternalAgentCard, api, clipboard } = await importTestBundle("external-agent-card-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents:
      'export {ExternalAgentCard} from "./ExternalAgentCard.tsx";export * as api from "@/lib/api-client";export * as clipboard from "@/lib/clipboard";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "external-agent-card-test-deps",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/api-client$/ }, () => ({ path: "api", namespace: "external-agent-test" }));
        build.onResolve({ filter: /^@\/i18n$/ }, () => ({ path: "i18n", namespace: "external-agent-test" }));
        build.onResolve({ filter: /^@\/lib\/clipboard$/ }, () => ({
          path: "clipboard",
          namespace: "external-agent-clipboard",
        }));
        build.onLoad({ filter: /.*/, namespace: "external-agent-clipboard" }, () => ({
          contents: `
            export const state = {writes:[]};
            export async function copyText(text){state.writes.push(text);}
          `,
        }));
        build.onLoad({ filter: /.*/, namespace: "external-agent-test" }, ({ path: p }) => ({
          contents:
            p === "i18n"
              ? 'export function useI18n(){return {t:(_key,fallback)=>fallback,language:"en-US"};}'
              : `
                export const state = {
                  snapshot: null,
                  calls: [],
                  listeners: {},
                  failSnapshot: false,
                };
                export function emitStatus(status){
                  state.listeners["externalAgent.status"]?.(status);
                }
                export async function subscribe(topic, key, on){
                  state.listeners[topic] = on;
                  return () => { delete state.listeners[topic]; };
                }
                export async function call(method, params){
                  state.calls.push({method, params});
                  if (method === "externalAgent.snapshot") {
                    if (state.failSnapshot) throw new Error("Unknown method: externalAgent.snapshot");
                    return structuredClone(state.snapshot);
                  }
                  if (method === "externalAgent.setConfig") {
                    if (params?.enabled !== undefined) state.snapshot.enabled = params.enabled;
                    if (params?.port !== undefined) state.snapshot.port = params.port;
                    state.snapshot.state = state.snapshot.enabled ? "running" : "disabled";
                    state.snapshot.url = state.snapshot.enabled
                      ? "http://127.0.0.1:" + state.snapshot.port + "/mcp"
                      : "";
                    return structuredClone(state.snapshot);
                  }
                  if (method === "externalAgent.rotateToken") {
                    state.snapshot.token = "new-token-xyz";
                    return structuredClone(state.snapshot);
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

const BASE_SNAPSHOT = {
  state: "disabled",
  port: 8789,
  url: "",
  enabled: false,
  token: "secret-token-123",
};

async function mount(t, snapshotOverrides = {}, mountOptions = {}) {
  const dom = installDomTestEnvironment();
  globalThis.window.setTimeout = globalThis.setTimeout;
  globalThis.window.clearTimeout = globalThis.clearTimeout;
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  api.state.snapshot = { ...BASE_SNAPSHOT, ...snapshotOverrides };
  api.state.calls.length = 0;
  api.state.listeners = {};
  api.state.failSnapshot = Boolean(mountOptions.failSnapshot);
  clipboard.state.writes.length = 0;

  let renderer;
  await act(async () => {
    renderer = create(createElement(ExternalAgentCard), {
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
    dom.restore();
  });

  const text = () => JSON.stringify(renderer.toJSON());
  const buttonByText = (label) =>
    renderer.root.findAll((node) => node.type === "button").find((node) => nodeText(node).includes(label));
  const click = async (label) => {
    const button = buttonByText(label);
    assert.ok(button, `button ${label} not found`);
    await act(async () => {
      button.props.onClick();
      await flush();
    });
  };
  const portInput = () => renderer.root.findAll((node) => node.type === "input" && node.props.type === "number")[0];
  const setPort = async (value) => {
    await act(async () => {
      portInput().props.onChange({ target: { value } });
      await flush();
    });
  };
  const selectTrigger = () =>
    renderer.root.findAll((node) => node.type === "button" && node.props["aria-haspopup"] === "listbox")[0];
  const selectClient = async (label) => {
    const trigger = selectTrigger();
    assert.ok(trigger, "client select trigger not found");
    await act(async () => {
      trigger.props.onClick();
      await flush();
    });
    const option = renderer.root
      .findAll((node) => node.props?.role === "option")
      .find((node) => nodeText(node).includes(label));
    assert.ok(option, `client option ${label} not found`);
    await act(async () => {
      option.props.onClick();
      await flush();
    });
  };
  const textareas = () =>
    renderer.root.findAll((node) => node.type === "textarea").map((node) => String(node.props.value ?? ""));
  return { renderer, text, click, buttonByText, portInput, setPort, selectTrigger, selectClient, textareas };
}

test("renders disabled by default with the token hidden and snippets masked until revealed", async (t) => {
  const { renderer, text, click } = await mount(t);
  assert.match(text(), /External agent access \(MCP\)/);
  assert.match(text(), /Disabled/);

  const toggle = renderer.root.find((node) => node.type === "button" && node.props.role === "switch");
  assert.equal(toggle.props["aria-checked"], false);

  // SecretTextInput keeps the token behind a password input until revealed.
  const tokenInput = renderer.root
    .findAll((node) => node.type === "input")
    .find((node) => node.props.value === "secret-token-123");
  assert.ok(tokenInput, "token input not found");
  assert.equal(tokenInput.props.type, "password");

  // Bootstrap prompt is shown by default; manual snippets are collapsed.
  let snippets = renderer.root
    .findAll((node) => node.type === "textarea")
    .map((node) => String(node.props.value ?? ""));
  assert.equal(snippets.length, 1, "only the bootstrap prompt textarea by default");
  assert.match(text(), /Let the agent configure itself \(recommended\)/);
  // Default client is Antigravity: prompt carries its config path and the
  // masked token, never the real token, and no script.
  assert.match(snippets[0], /%USERPROFILE%\\\.gemini\\config\\mcp_config\.json/);
  assert.match(snippets[0], /"serverUrl":\s*"http:\/\/127\.0\.0\.1:8789\/mcp"/);
  assert.match(snippets[0], /"Authorization":\s*"Bearer ••••••••"/);
  assert.match(snippets[0], /pi_capabilities/);
  assert.ok(!snippets[0].includes("secret-token-123"), "bootstrap prompt token masked by default");
  assert.doesNotMatch(snippets[0], /pi-desktop-mcp-bootstrap/, "no bootstrap script in prompt");
  assert.doesNotMatch(snippets[0], /--client/, "no script invocation in prompt");

  await click("Manual setup (fallback)");
  snippets = renderer.root.findAll((node) => node.type === "textarea").map((node) => String(node.props.value ?? ""));
  assert.equal(snippets.length, 4, "bootstrap prompt plus three manual snippets");
  assert.match(snippets[1], /"serverUrl":\s*"http:\/\/127\.0\.0\.1:8789\/mcp"/);
  assert.match(snippets[1], /"Authorization":\s*"Bearer ••••••••"/);
  assert.match(snippets[1], /"timeoutSeconds":\s*-1/);
  assert.match(snippets[2], /"httpUrl":\s*"http:\/\/127\.0\.0\.1:8789\/mcp"/);
  assert.match(snippets[2], /"Authorization":\s*"Bearer ••••••••"/);
  assert.match(snippets[3], /"url":\s*"http:\/\/127\.0\.0\.1:8789\/mcp"/);
  assert.match(snippets[3], /"Authorization":\s*"Bearer ••••••••"/);
  assert.ok(!snippets[1].includes("secret-token-123"), "token masked in antigravity snippet by default");
  assert.ok(!snippets[2].includes("secret-token-123"), "token masked in gemini snippet by default");
  assert.ok(!snippets[3].includes("secret-token-123"), "token masked in generic snippet by default");

  await click("Show");
  const revealed = renderer.root
    .findAll((node) => node.type === "textarea")
    .map((node) => String(node.props.value ?? ""));
  assert.match(
    revealed[0],
    /"Authorization":\s*"Bearer secret-token-123"/,
    "reveal shows the real token in the prompt",
  );
  assert.match(revealed[1], /"Authorization":\s*"Bearer secret-token-123"/);
  assert.match(revealed[2], /"Authorization":\s*"Bearer secret-token-123"/);
  assert.match(revealed[3], /"Authorization":\s*"Bearer secret-token-123"/);
  assert.match(snippets[2], /"timeout":\s*600000/);
  assert.match(text(), /Generic MCP client/);
  assert.match(text(), /Restart the client after saving/);
  assert.match(text(), /Treat the token like a password/);
});

test("toggling enabled calls setConfig({enabled:true})", async (t) => {
  const { renderer, text } = await mount(t);
  const toggle = renderer.root.find((node) => node.type === "button" && node.props.role === "switch");
  await act(async () => {
    toggle.props.onClick();
    await flush();
  });
  assert.deepEqual(
    api.state.calls.find((entry) => entry.method === "externalAgent.setConfig"),
    { method: "externalAgent.setConfig", params: { enabled: true } },
  );
  assert.match(text(), /Running/);
  assert.match(text(), /http:\/\/127\.0\.0\.1:8789\/mcp/);
});

test("port validation rejects 80/70000 and accepts a valid port", async (t) => {
  const { text, click, setPort } = await mount(t, { port: 9000, url: "http://127.0.0.1:9000/mcp" });

  await setPort("80");
  assert.match(text(), /Port must be between 1024 and 65535/);

  await setPort("70000");
  assert.match(text(), /Port must be between 1024 and 65535/);
  assert.equal(
    api.state.calls.some((entry) => entry.method === "externalAgent.setConfig"),
    false,
  );

  await setPort("8789");
  assert.doesNotMatch(text(), /Port must be between 1024 and 65535/);
  await click("Apply port");
  assert.deepEqual(
    api.state.calls.find((entry) => entry.method === "externalAgent.setConfig"),
    { method: "externalAgent.setConfig", params: { port: 8789 } },
  );
});

test("status line renders running + url and port-conflict + detail from the stream", async (t) => {
  const { text } = await mount(t, { enabled: true, state: "starting", port: 8799, url: "" });

  await act(async () => {
    api.emitStatus({ state: "running", port: 8799, url: "http://127.0.0.1:8799/mcp" });
    await flush();
  });
  assert.match(text(), /Running/);
  assert.match(text(), /http:\/\/127\.0\.0\.1:8799\/mcp/);

  await act(async () => {
    api.emitStatus({
      state: "port-conflict",
      port: 8799,
      url: "",
      detail: "listen EADDRINUSE: address already in use 127.0.0.1:8799",
    });
    await flush();
  });
  assert.match(text(), /Port in use/);
  assert.match(text(), /EADDRINUSE/);
});

test("copy buttons write the token and snippets through the clipboard helper", async (t) => {
  const { renderer, click } = await mount(t);
  await click("Copy");
  assert.deepEqual(clipboard.state.writes, ["secret-token-123"]);

  // Next plain "Copy" is the bootstrap prompt: always the real (unmasked)
  // prompt even though the textarea shows the token masked.
  await click("Copy");
  assert.equal(clipboard.state.writes.length, 2);
  assert.match(clipboard.state.writes[1], /"Authorization":\s*"Bearer secret-token-123"/);
  assert.match(clipboard.state.writes[1], /mcp_config\.json/);
  assert.doesNotMatch(clipboard.state.writes[1], /pi-desktop-mcp-bootstrap/);

  // Expand manual snippets and copy the Antigravity snippet (second Copy
  // button after the bootstrap one, token button now reads "Copied").
  await click("Manual setup (fallback)");
  const copyButtons = renderer.root
    .findAll((node) => node.type === "button")
    .filter((node) => nodeText(node).includes("Copy"));
  assert.ok(copyButtons.length >= 2, "snippet copy buttons present");
  await act(async () => {
    copyButtons[1].props.onClick();
    await flush();
  });
  assert.equal(clipboard.state.writes.length, 3);
  assert.match(clipboard.state.writes[2], /"pi-desktop"/);
  assert.match(clipboard.state.writes[2], /Bearer secret-token-123/);
});

test("client select switches the prompt path and entry; default is Antigravity", async (t) => {
  const { textareas, selectClient, selectTrigger } = await mount(t);
  assert.equal(selectTrigger().props.disabled, false);
  assert.match(textareas()[0], /mcp_config\.json/);
  assert.match(textareas()[0], /"serverUrl"/);

  await selectClient("Gemini CLI");
  let prompt = textareas()[0];
  assert.match(prompt, /~\/.gemini\/settings\.json/);
  assert.match(prompt, /"httpUrl":\s*"http:\/\/127\.0\.0\.1:8789\/mcp"/);
  assert.match(prompt, /"timeout":\s*600000/);
  assert.match(prompt, /"Authorization":\s*"Bearer ••••••••"/);
  assert.ok(!prompt.includes("secret-token-123"), "masked after switching client");

  await selectClient("Generic MCP client");
  prompt = textareas()[0];
  assert.match(prompt, /~\/.claude\.json/);
  assert.match(prompt, /"url":\s*"http:\/\/127\.0\.0\.1:8789\/mcp"/);
  assert.doesNotMatch(prompt, /"serverUrl"|"httpUrl"/);
});

test("no token yet: bootstrap block disabled with hint instead of an empty-token prompt", async (t) => {
  const { renderer, text, textareas, selectTrigger } = await mount(t, { token: "" });
  assert.match(text(), /No access token yet/);
  assert.equal(textareas().length, 0, "no prompt textarea without a token");
  assert.equal(selectTrigger().props.disabled, true, "client select disabled without a token");
  const copyButtons = renderer.root
    .findAll((node) => node.type === "button")
    .filter((node) => nodeText(node).includes("Copy"));
  assert.ok(
    copyButtons.length >= 2 && copyButtons.every((node) => node.props.disabled),
    "copy buttons disabled without a token",
  );
  assert.doesNotMatch(text(), /Bearer\\s*"/);
});

test("snapshot failure shows the module-not-loaded error state and nothing else", async (t) => {
  const { renderer, text } = await mount(t, {}, { failSnapshot: true });
  assert.match(text(), /External agent access \(MCP\)/);
  assert.match(text(), /External agent module not loaded yet/);
  assert.match(text(), /Restart Pi Desktop, then return to this page\./);
  assert.match(text(), /Unknown method: externalAgent\.snapshot/);
  // No snippets, token controls, enable toggle, or bootstrap block.
  assert.equal(renderer.root.findAll((node) => node.type === "textarea").length, 0);
  assert.equal(renderer.root.findAll((node) => node.type === "button" && node.props.role === "switch").length, 0);
  assert.doesNotMatch(text(), /Access token/);
  assert.doesNotMatch(text(), /Manual setup \(fallback\)/);
  assert.doesNotMatch(text(), /serverUrl/);
  assert.doesNotMatch(text(), /secret-token-123/);
});

test("rotate requires confirmation, then calls rotateToken", async (t) => {
  const { renderer, text, click, buttonByText } = await mount(t);

  await click("Regenerate");
  assert.match(text(), /Regenerate the access token\?/);
  assert.equal(
    api.state.calls.some((entry) => entry.method === "externalAgent.rotateToken"),
    false,
  );

  // Cancel path: dialog closes, no rotation.
  await click("Cancel");
  assert.equal(
    api.state.calls.some((entry) => entry.method === "externalAgent.rotateToken"),
    false,
  );

  // Confirm path: the dialog's confirm button is the last "Regenerate" button.
  await click("Regenerate");
  const confirmButtons = renderer.root
    .findAll((node) => node.type === "button")
    .filter((node) => nodeText(node).includes("Regenerate"));
  const confirmButton = confirmButtons.at(-1);
  assert.ok(confirmButton, "confirm button not found");
  await act(async () => {
    confirmButton.props.onClick();
    await flush();
  });
  assert.equal(
    api.state.calls.some((entry) => entry.method === "externalAgent.rotateToken"),
    true,
  );
  const tokenInput = renderer.root
    .findAll((node) => node.type === "input")
    .find((node) => node.props.value === "new-token-xyz");
  assert.ok(tokenInput, "rotated token not rendered");
  assert.ok(buttonByText("Copy"), "copy button still present after rotation");
});
