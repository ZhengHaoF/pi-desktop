/**
 * Dedicated External Agents settings page: three concise sections render in
 * order, the enable card (with the generic MCP snippet, token masked) is
 * mounted inside, and the audit list renders mocked auto-approvals, its empty
 * state, and re-fetches on Refresh.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { ExternalAgentSettings, api } = await importTestBundle("external-agent-settings-ui", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "tsx",
    contents:
      'export {ExternalAgentSettings} from "./ExternalAgentSettings.tsx";export * as api from "@/lib/api-client";',
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "external-agent-settings-test-deps",
      setup(build) {
        build.onResolve({ filter: /^@\/lib\/api-client$/ }, () => ({
          path: "api",
          namespace: "external-agent-settings-test",
        }));
        build.onResolve({ filter: /^@\/i18n$/ }, () => ({ path: "i18n", namespace: "external-agent-settings-test" }));
        build.onResolve({ filter: /^@\/lib\/clipboard$/ }, () => ({
          path: "clipboard",
          namespace: "external-agent-settings-clipboard",
        }));
        build.onLoad({ filter: /.*/, namespace: "external-agent-settings-clipboard" }, () => ({
          contents: `export async function copyText(){}`,
        }));
        build.onLoad({ filter: /.*/, namespace: "external-agent-settings-test" }, ({ path: p }) => ({
          contents:
            p === "i18n"
              ? 'export function useI18n(){return {t:(key,fallback)=>fallback,language:"en-US"};}'
              : `
                export const state = {
                  snapshot: {
                    state: "running",
                    port: 8789,
                    url: "http://127.0.0.1:8789/mcp",
                    enabled: true,
                    token: "secret-token-123",
                    fallbackEnabled: false,
                    fallbackModel: null,
                  },
                  calls: [],
                  listeners: {},
                  auditEntries: [
                    { ts: 1700000000000, kind: "autoApproval", method: "confirm", title: "Allow tool?", sessionId: "abcdef1234567890" },
                    { ts: 1699999999500, kind: "modelFallback", ok: true, fromModel: "primary/a", toModel: "backup/b", title: "Switched after 429", sessionId: "fallback12345678" },
                    { ts: 1699999999000, kind: "call", tool: "pi_call", method: "sessions.list" },
                  ],
                };
                export async function subscribe(topic, key, on) {
                  state.listeners[topic] = on;
                  return () => { delete state.listeners[topic]; };
                }
                export async function call(method, params) {
                  state.calls.push({ method, params });
                  if (method === "externalAgent.snapshot") return structuredClone(state.snapshot);
                  if (method === "externalAgent.audit") return { entries: structuredClone(state.auditEntries) };
                  if (method === "models.list") {
                    return {
                      models: [
                        { provider: "anthropic", id: "sonnet", name: "Sonnet" },
                        { provider: "pi-desktop-router", id: "auto", name: "Auto", virtual: true },
                      ],
                    };
                  }
                  if (method === "externalAgent.setConfig") {
                    if (params?.enabled !== undefined) state.snapshot.enabled = params.enabled;
                    if (params?.port !== undefined) state.snapshot.port = params.port;
                    if (params?.fallbackEnabled !== undefined) state.snapshot.fallbackEnabled = params.fallbackEnabled;
                    if (params?.fallbackModel !== undefined) state.snapshot.fallbackModel = params.fallbackModel;
                    return structuredClone(state.snapshot);
                  }
                  if (method === "externalAgent.rotateToken") return structuredClone(state.snapshot);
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

async function mount(t, auditEntries) {
  const dom = installDomTestEnvironment();
  globalThis.window.setTimeout = globalThis.setTimeout;
  globalThis.window.clearTimeout = globalThis.clearTimeout;
  globalThis.window.setInterval = globalThis.setInterval;
  globalThis.window.clearInterval = globalThis.clearInterval;
  globalThis.window.piBridge = { openExternal: async () => {} };
  api.state.calls.length = 0;
  api.state.listeners = {};
  if (auditEntries !== undefined) api.state.auditEntries = auditEntries;

  let renderer;
  await act(async () => {
    renderer = create(createElement(ExternalAgentSettings), {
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

const auditCallCount = () => api.state.calls.filter((c) => c.method === "externalAgent.audit").length;

test("renders concise plain-language sections in order, card and generic snippet masked", async (t) => {
  const defaultAudit = api.state.auditEntries;
  const renderer = await mount(t);
  const text = JSON.stringify(renderer.toJSON());

  const titles = ["Overview", "Enable & connect", "Model error fallback", "Security & audit"];
  let last = -1;
  for (const title of titles) {
    const idx = text.indexOf(title);
    assert.ok(idx > last, `section ${title} in order`);
    last = idx;
  }

  // Developer-only tutorial, tool-name dump, capability list, and design-doc link are gone from the page UI
  // (pi_capabilities remains only inside the copyable agent bootstrap prompt textarea).
  assert.doesNotMatch(text, /Tutorial/);
  assert.doesNotMatch(text, /Example sequence/);
  assert.doesNotMatch(text, /Direct tools \(23\)/);
  assert.doesNotMatch(text, /pi_sessions_list/);
  assert.doesNotMatch(text, /What it can and cannot do/);
  assert.doesNotMatch(text, /View the full design document/);

  // The existing card is mounted inside (its section label + switch).
  assert.match(text, /External agent access \(MCP\)/);
  assert.ok(renderer.root.findAll((n) => n.type === "button" && n.props.role === "switch").length >= 1);

  // Direct-config prompt present (first textarea, Antigravity default,
  // token masked); manual snippets collapsed behind the fallback toggle.
  let snippets = renderer.root.findAll((n) => n.type === "textarea").map((n) => String(n.props.value ?? ""));
  assert.equal(snippets.length, 1);
  assert.match(snippets[0], /%USERPROFILE%\\\.gemini\\config\\mcp_config\.json/);
  assert.match(snippets[0], /"serverUrl":\s*"http:\/\/127\.0\.0\.1:8789\/mcp"/);
  assert.match(snippets[0], /"Authorization":\s*"Bearer ••••••••"/);
  assert.doesNotMatch(snippets[0], /pi-desktop-mcp-bootstrap/);
  assert.ok(!snippets[0].includes("secret-token-123"));
  assert.match(text, /Let the agent configure itself \(recommended\)/);
  assert.doesNotMatch(text, /Manual setup \(fallback\)[\s\S]*timeoutSeconds/);

  const manualToggle = renderer.root
    .findAll((n) => n.type === "button")
    .find((n) => nodeText(n).includes("Manual setup (fallback)"));
  assert.ok(manualToggle, "manual setup toggle not found");
  await act(async () => {
    manualToggle.props.onClick();
    await flush();
  });
  // Generic snippet present with masked token (fourth textarea).
  snippets = renderer.root.findAll((n) => n.type === "textarea").map((n) => String(n.props.value ?? ""));
  assert.equal(snippets.length, 4);
  assert.match(snippets[3], /"url":\s*"http:\/\/127\.0\.0\.1:8789\/mcp"/);
  assert.match(snippets[3], /"Authorization":\s*"Bearer ••••••••"/);
  assert.ok(!snippets[3].includes("secret-token-123"));
  assert.match(JSON.stringify(renderer.toJSON()), /Generic MCP client/);
  assert.match(text, /Restart the client after saving/);

  // Audit list renders the mocked auto-approval (short session id, no token).
  assert.match(text, /Recent auto-approvals/);
  assert.match(text, /Allow tool\?/);
  assert.match(text, /abcdef12/);
  // Model fallback events are visible in the audit section with both models.
  assert.match(text, /Model fallbacks/);
  assert.match(text, /Switched after 429/);
  assert.match(nodeText(renderer.toJSON()), /primary\/a → backup\/b/);
  assert.ok(auditCallCount() >= 1);
  assert.deepEqual(api.state.calls.find((c) => c.method === "externalAgent.audit").params, { limit: 50 });

  // Refresh re-fetches.
  const before = auditCallCount();
  const refresh = renderer.root.findAll((n) => n.type === "button").find((n) => nodeText(n).includes("Refresh"));
  assert.ok(refresh, "refresh button not found");
  await act(async () => {
    refresh.props.onClick();
    await flush();
  });
  assert.equal(auditCallCount(), before + 1);
  api.state.auditEntries = defaultAudit;
});

test("fallback section lists physical models only and saves through externalAgent.setConfig", async (t) => {
  const renderer = await mount(t);
  const fallbackSwitch = renderer.root.find(
    (node) =>
      node.type === "button" &&
      node.props.role === "switch" &&
      node.props["aria-label"] === "Enable automatic model fallback",
  );
  await act(async () => {
    fallbackSwitch.props.onClick();
    await flush();
  });

  const trigger = renderer.root
    .findAll((node) => node.type === "button" && node.props["aria-haspopup"] === "listbox")
    .find((node) => nodeText(node).includes("Select a fallback model"));
  assert.ok(trigger, "fallback model select not found");
  await act(async () => {
    trigger.props.onClick();
    await flush();
  });
  const optionLabels = renderer.root
    .findAll((node) => node.type === "div" && node.props.role === "option")
    .map((node) => nodeText(node));
  assert.ok(
    optionLabels.some((label) => label.includes("Sonnet")),
    "physical model missing",
  );
  assert.ok(!optionLabels.some((label) => label.includes("Auto")), "virtual Auto model must be excluded");

  const searchInput = renderer.root.find(
    (node) => node.type === "input" && node.props.placeholder === "Search models…",
  );
  await act(async () => {
    searchInput.props.onChange({ target: { value: "sonnet" } });
    await flush();
  });
  const filteredLabels = renderer.root
    .findAll((node) => node.type === "div" && node.props.role === "option")
    .map((node) => nodeText(node));
  assert.equal(filteredLabels.length, 1);
  assert.match(filteredLabels[0], /Sonnet/);
  const sonnet = renderer.root
    .findAll((node) => node.type === "div" && node.props.role === "option")
    .find((node) => nodeText(node).includes("Sonnet"));
  await act(async () => {
    sonnet.props.onClick();
    await flush();
  });

  const save = renderer.root
    .findAll((node) => node.type === "button")
    .find((node) => nodeText(node).includes("Save fallback settings"));
  assert.ok(save, "save fallback settings button not found");
  await act(async () => {
    save.props.onClick();
    await flush();
  });

  const setConfig = api.state.calls.filter((entry) => entry.method === "externalAgent.setConfig").at(-1);
  assert.deepEqual(setConfig.params, {
    fallbackEnabled: true,
    fallbackModel: { provider: "anthropic", modelId: "sonnet" },
  });
  assert.ok(api.state.calls.some((entry) => entry.method === "models.list"));
  assert.match(JSON.stringify(renderer.toJSON()), /Saved/);
});

test("audit empty state shows when there are no auto-approvals", async (t) => {
  const previous = api.state.auditEntries;
  const renderer = await mount(t, []);
  const text = JSON.stringify(renderer.toJSON());
  assert.match(text, /No auto-approvals yet\./);
  api.state.auditEntries = previous;
});
