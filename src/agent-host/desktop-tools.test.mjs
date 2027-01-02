import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { DESKTOP_TOOL_NAMES, computerUseDiscoveryNotice, createComputerUseDiscoveryExtension } = await importTestBundle(
  "pi-desktop-computer-use-discovery",
  {
    packages: "external",
    stdin: {
      contents:
        'export { DESKTOP_TOOL_NAMES, computerUseDiscoveryNotice, createComputerUseDiscoveryExtension } from "./desktop-tools.ts";',
      resolveDir: import.meta.dirname,
      loader: "ts",
    },
  },
);

const DISABLED = {
  revision: 0,
  enabled: false,
  mode: "ask",
  ready: false,
  sessionPermissions: {},
  generatedAt: 0,
};

test("a desktop_* search explains that Computer Use is off and where to turn it on", () => {
  const notice = computerUseDiscoveryNotice(DISABLED, "desktop_observe desktop_screenshot computer use");
  assert.match(notice, /not enabled in Pi Desktop/);
  assert.match(notice, /Settings → Permissions → Computer Use/);
  for (const name of DESKTOP_TOOL_NAMES) assert.match(notice, new RegExp(name));
});

test("stays silent for unrelated searches and for sessions that have the tools", () => {
  assert.equal(computerUseDiscoveryNotice(DISABLED, "postgres migration script"), undefined);
  assert.equal(computerUseDiscoveryNotice(DISABLED, ""), undefined);
  assert.equal(computerUseDiscoveryNotice(DISABLED, undefined), undefined);
  assert.equal(computerUseDiscoveryNotice({ ...DISABLED, enabled: true, ready: true }, "desktop_observe"), undefined);
});

test("separates an enabled-but-not-ready device from the off switch", () => {
  const notice = computerUseDiscoveryNotice({ ...DISABLED, enabled: true }, "take a screenshot");
  assert.match(notice, /enabled in Pi Desktop/);
  assert.match(notice, /not ready/);
  assert.doesNotMatch(notice, /turn it on/);
});

function toolResultHandler() {
  const handlers = new Map();
  createComputerUseDiscoveryExtension().factory({ on: (name, handler) => handlers.set(name, handler) });
  const handler = handlers.get("tool_result");
  assert.ok(handler, "the extension registers a tool_result handler");
  return handler;
}

test("the tool_result hook appends the hint to a Computer Use tool_search", async () => {
  const handler = toolResultHandler();
  const appended = await handler({
    toolName: "tool_search",
    input: { query: "desktop_observe desktop_screenshot desktop_app" },
    content: [{ type: "text", text: "No matching tools found." }],
  });
  assert.equal(appended.content.length, 2);
  assert.equal(appended.content[0].text, "No matching tools found.");
  assert.match(appended.content[1].text, /Settings → Permissions → Computer Use/);
});

test("the tool_result hook leaves other calls and duplicate text untouched", async () => {
  const handler = toolResultHandler();
  assert.equal(await handler({ toolName: "tool_search", input: { query: "sqlite" }, content: [] }), undefined);
  assert.equal(await handler({ toolName: "grep", input: { query: "desktop" }, content: [] }), undefined);
  assert.equal(
    await handler({
      toolName: "tool_search",
      input: { query: "desktop" },
      content: [
        { type: "text", text: "No matching tools found." },
        { type: "text", text: computerUseDiscoveryNotice(DISABLED, "desktop") },
      ],
    }),
    undefined,
  );
});
