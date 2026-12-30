/**
 * SessionWriterBar: peer-held shows a busy hint + force takeover; self-held
 * shows a give-up (release); idle/disabled render nothing; conflict shows a
 * preserved-both-copies notice. RPC is irrelevant — the state is injected.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { inlinePortalPlugin, installDomTestEnvironment } from "./ui/dom-test-env.mjs";

const { SessionWriterBar } = await importTestBundle("session-writer-bar", {
  packages: "external",
  stdin: {
    contents: `export { SessionWriterBar } from "./SessionWriterBar.tsx";`,
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*", "lucide-react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "writer-bar-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\/i18n$/ }, () => ({ path: "@/i18n", namespace: "writer-bar" }));
        build.onLoad({ filter: /.*/, namespace: "writer-bar" }, () => ({
          contents: 'const t = (_k, f) => f; export const useI18n = () => ({ t, language: "en-US" });',
        }));
      },
    },
  ],
});

function instText(node) {
  let s = "";
  for (const c of node.children || []) s += typeof c === "string" ? c : instText(c);
  return s;
}

const baseState = {
  enabled: true,
  writer: undefined,
  held: false,
  blocked: false,
  busy: false,
  acquire: async () => ({ granted: true }),
  release: async () => {},
  refresh: () => {},
};

const createNodeMock = () => ({
  focus() {},
  querySelectorAll: () => [],
  getClientRects: () => [{}],
  contains: () => false,
  style: {},
});

test("peer-held bar shows the busy hint and forces takeover", async () => {
  const dom = installDomTestEnvironment();
  const calls = [];
  const state = {
    ...baseState,
    blocked: true,
    writer: { hostId: "host-b", leaseId: "l", baseSize: 10, acquiredAt: "a", expiresAt: "e" },
    acquire: async (force) => {
      calls.push(force);
      return { granted: true };
    },
  };
  let root;
  try {
    await act(async () => {
      root = create(createElement(SessionWriterBar, { state, hostLabel: "Office" }), { createNodeMock });
    });
    const json = JSON.stringify(root.toJSON());
    assert.ok(json.includes("Office is writing"), "busy hint names the host");
    const buttons = root.root.findAll((n) => n.type === "button");
    const takeover = buttons.find((b) => instText(b).includes("Take over"));
    assert.ok(takeover, "takeover button present");
    await act(async () => {
      takeover.props.onClick();
    });
    assert.deepEqual(calls, [true], "takeover acquires with force");
  } finally {
    dom.restore();
  }
});

test("self-held bar offers give-up; idle and disabled render nothing", async () => {
  const dom = installDomTestEnvironment();
  const releases = [];
  const held = { ...baseState, held: true, release: async () => releases.push(1) };
  let root;
  try {
    await act(async () => {
      root = create(createElement(SessionWriterBar, { state: held }), { createNodeMock });
    });
    assert.ok(JSON.stringify(root.toJSON()).includes("You are writing"), "self-held hint");
    const giveUp = root.root.findAll((n) => n.type === "button").find((b) => instText(b).includes("Give up"));
    assert.ok(giveUp, "give-up button present");
    await act(async () => {
      giveUp.props.onClick();
    });
    assert.equal(releases.length, 1, "give-up releases the lease");

    await act(async () => {
      root = create(createElement(SessionWriterBar, { state: baseState }), { createNodeMock });
    });
    assert.equal(root.toJSON(), null, "idle renders nothing");
    await act(async () => {
      root = create(createElement(SessionWriterBar, { state: { ...baseState, enabled: false } }), { createNodeMock });
    });
    assert.equal(root.toJSON(), null, "disabled renders nothing");
  } finally {
    dom.restore();
  }
});

test("conflict notice preserves both copies", async () => {
  const dom = installDomTestEnvironment();
  let root;
  try {
    await act(async () => {
      root = create(createElement(SessionWriterBar, { state: baseState, conflict: true }), { createNodeMock });
    });
    assert.ok(JSON.stringify(root.toJSON()).includes("both copies kept"), "conflict notice shown");
  } finally {
    dom.restore();
  }
});
