/**
 * Dedicated External Agents settings page: all six sections render in order,
 * the tutorial has six steps, the enable card (with the generic MCP snippet,
 * token masked) is mounted inside, and the audit list renders mocked
 * auto-approvals, its empty state, and re-fetches on Refresh.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { ExternalAgentSettings, api } = await importTestBundle("external-agent-settings-ui", {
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
                  snapshot: { state: "running", port: 8789, url: "http://127.0.0.1:8789/mcp", enabled: true, token: "secret-token-123" },
                  calls: [],
                  listeners: {},
                  auditEntries: [
                    { ts: 1700000000000, kind: "autoApproval", method: "confirm", title: "Allow tool?", sessionId: "abcdef1234567890" },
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
                  if (method === "externalAgent.setConfig" || method === "externalAgent.rotateToken") {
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

test("renders all sections in order, six tutorial steps, card and generic snippet masked", async (t) => {
  const defaultAudit = api.state.auditEntries;
  const renderer = await mount(t);
  const text = JSON.stringify(renderer.toJSON());

  const titles = [
    "Overview",
    "Enable & connect",
    "Client configuration",
    "Tutorial",
    "Capabilities & limits",
    "Security & audit",
  ];
  let last = -1;
  for (const title of titles) {
    const idx = text.indexOf(title);
    assert.ok(idx > last, `section ${title} in order`);
    last = idx;
  }

  assert.equal(renderer.root.findAll((n) => n.type === "li").length, 6);
  assert.match(text, /pi_capabilities → pi_delegate_start → pi_delegate_wait → pi_delegate_resume/);
  assert.match(text, /pi_delegate_resume/);
  // Direct-tool groups covering the 23 tools.
  assert.match(text, /pi_sessions_list/);
  assert.match(text, /pi_delegate_start/);
  assert.match(text, /pi_files_read/);
  assert.match(text, /pi_pending_requests/);
  assert.match(text, /pi_call/);
  assert.match(text, /Never exposed/);
  assert.match(text, /10 KiB/);

  // The existing card is mounted inside (its section label + switch).
  assert.match(text, /External agent access \(MCP\)/);
  assert.ok(renderer.root.find((n) => n.type === "button" && n.props.role === "switch"));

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

  // Design-doc link via the existing openExternal helper surface.
  assert.match(text, /View the full design document/);
  api.state.auditEntries = defaultAudit;
});

test("audit empty state shows when there are no auto-approvals", async (t) => {
  const previous = api.state.auditEntries;
  const renderer = await mount(t, []);
  const text = JSON.stringify(renderer.toJSON());
  assert.match(text, /No auto-approvals yet\./);
  api.state.auditEntries = previous;
});
