/**
 * Peer session section + read-only viewer: expand pulls the on-demand list,
 * opening a row shows the transcript with a Load-more pager. RPC is a fake;
 * MarkdownBody is stubbed so the bundle stays light. Dialog portals inline.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { inlinePortalPlugin, installDomTestEnvironment } from "../ui/dom-test-env.mjs";

const remoteList = {
  hostId: "host-b",
  sessions: [
    {
      id: "s1",
      name: "Peer session",
      created: "2026-01-01T00:00:00Z",
      modified: "2026-01-03T00:00:00Z",
      messageCount: 3,
      firstMessage: "hello",
    },
  ],
};
const remoteContext = {
  messages: [
    { role: "user", text: "hello there", tools: [] },
    { role: "assistant", text: "hi friend", tools: [{ name: "read" }] },
  ],
  nextCursor: "2",
  totalMessages: 5,
};
const remoteSummary = {
  summary: "# Session summary\nGoal: build the feature",
  name: "Peer session",
  messageCount: 3,
  projectId: "proj:shared",
};

const { PeerSessionSection } = await importTestBundle("peer-sessions", {
  packages: "external",
  stdin: {
    contents: `export { PeerSessionSection } from "./PeerSessionSection.tsx";`,
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*", "lucide-react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "peer-sessions-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\/(i18n|lib\/api-client|components\/MarkdownBody)$/ }, ({ path }) => ({
          path,
          namespace: "peer-fixture",
        }));
        build.onLoad({ filter: /.*/, namespace: "peer-fixture" }, ({ path }) => {
          if (path === "@/i18n") {
            return { contents: 'const t = (_k, f) => f; export const useI18n = () => ({ t, language: "en-US" });' };
          }
          if (path === "@/components/MarkdownBody") {
            return {
              contents:
                'import { createElement } from "react"; export const MarkdownBody = ({ children }) => createElement("div", { "data-markdown": "true" }, children);',
            };
          }
          return {
            contents: `export function call(method) {
              if (method === "sessions.remoteList") return Promise.resolve(${JSON.stringify(remoteList)});
              if (method === "sessions.remoteContext") return Promise.resolve(${JSON.stringify(remoteContext)});
              if (method === "sessions.remoteSummary") return Promise.resolve(${JSON.stringify(remoteSummary)});
              return Promise.resolve({});
            }`,
          };
        });
      },
    },
  ],
});

function instText(node) {
  let s = "";
  for (const c of node.children || []) s += typeof c === "string" ? c : instText(c);
  return s;
}

test("peer session section lists on expand and opens the read-only viewer with paging", async () => {
  const dom = installDomTestEnvironment();
  const createNodeMock = () => ({
    focus() {},
    querySelectorAll: () => [],
    getClientRects: () => [{}],
    contains: () => false,
    style: {},
  });
  let root;
  try {
    await act(async () => {
      root = create(
        createElement(PeerSessionSection, {
          projectId: "proj:shared",
          hosts: [{ hostId: "host-b", label: "Office", state: "online" }],
        }),
        { createNodeMock },
      );
    });
    const buttons = () => root.root.findAll((n) => n.type === "button");
    const toggle = buttons().find((b) => b.props["aria-expanded"] !== undefined);
    assert.ok(toggle, "header toggle exists");
    assert.equal(toggle.props["aria-expanded"], false);
    assert.ok(!buttons().some((b) => instText(b).includes("Peer session")), "no rows before expand");

    await act(async () => {
      toggle.props.onClick();
    });
    const row = buttons().find((b) => instText(b).includes("Peer session"));
    assert.ok(row, "session row appears after expand");

    await act(async () => {
      row.props.onClick();
    });
    const json = JSON.stringify(root.toJSON());
    assert.ok(json.includes("hello there"), "user message rendered");
    assert.ok(json.includes("hi friend"), "assistant message rendered");
    assert.ok(json.includes("Read-only"), "read-only chip shown");
    const loadMore = buttons().find((b) => instText(b).includes("Load more"));
    assert.ok(loadMore, "load more present when nextCursor");

    await act(async () => {
      loadMore.props.onClick();
    });
    const occurrences = (JSON.stringify(root.toJSON()).match(/hi friend/g) || []).length;
    assert.equal(occurrences, 2, "load more appends the next page");
  } finally {
    dom.restore();
  }
});

test("handoff confirms, fetches the summary and hands the prefill upward", async () => {
  const dom = installDomTestEnvironment();
  const createNodeMock = () => ({
    focus() {},
    querySelectorAll: () => [],
    getClientRects: () => [{}],
    contains: () => false,
    style: {},
  });
  const handoffs = [];
  let root;
  try {
    await act(async () => {
      root = create(
        createElement(PeerSessionSection, {
          projectId: "proj:shared",
          hosts: [{ hostId: "host-b", label: "Office", state: "online" }],
          onHandoff: (prefill) => handoffs.push(prefill),
        }),
        { createNodeMock },
      );
    });
    const buttons = () => root.root.findAll((n) => n.type === "button");
    const toggle = buttons().find((b) => b.props["aria-expanded"] !== undefined);
    await act(async () => {
      toggle.props.onClick();
    });
    const row = buttons().find((b) => instText(b).includes("Peer session"));
    await act(async () => {
      row.props.onClick();
    });
    const handoffBtn = buttons().find((b) => instText(b).includes("Continue on this computer"));
    assert.ok(handoffBtn, "handoff button present");
    await act(async () => {
      handoffBtn.props.onClick();
    });
    const confirmBtn = buttons().find((b) => instText(b).trim() === "Confirm");
    assert.ok(confirmBtn, "confirm dialog shown");
    await act(async () => {
      confirmBtn.props.onClick();
    });
    assert.equal(handoffs.length, 1, "onHandoff called once");
    assert.ok(handoffs[0].includes("Office"), "attribution names the host");
    assert.ok(handoffs[0].includes("# Session summary"), "summary included");
  } finally {
    dom.restore();
  }
});
