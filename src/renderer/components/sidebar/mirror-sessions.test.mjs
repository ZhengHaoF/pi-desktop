/**
 * Mirror session section: replicas list without expanding, rows open the
 * read-only mirror viewer (local pages, no handoff), stream updates refresh
 * the list and an empty store hides the section. RPC/subscribe are fakes;
 * MarkdownBody is stubbed so the bundle stays light. Dialog portals inline.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { inlinePortalPlugin, installDomTestEnvironment } from "../ui/dom-test-env.mjs";

const mirrorList = {
  sessions: [
    {
      sessionId: "s1",
      projectId: "proj:shared",
      name: "Mirrored session",
      originHostId: "host-a",
      size: 120,
      modified: "2026-01-03T00:00:00Z",
      state: "synced",
    },
  ],
};
const mirrorContext = {
  messages: [
    { role: "user", text: "hello mirror", tools: [] },
    { role: "assistant", text: "hi from replica", tools: [{ name: "read" }] },
  ],
  nextCursor: "2",
  totalMessages: 5,
};

const { MirrorSessionSection } = await importTestBundle("mirror-sessions", {
  packages: "external",
  stdin: {
    contents: `export { MirrorSessionSection } from "./MirrorSessionSection.tsx";`,
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*", "lucide-react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "mirror-sessions-fixture",
      setup(build) {
        build.onResolve(
          { filter: /^@\/(i18n|lib\/api-client|components\/MarkdownBody|hooks\/usePeerPresence)$/ },
          ({ path }) => ({ path, namespace: "mirror-fixture" }),
        );
        build.onLoad({ filter: /.*/, namespace: "mirror-fixture" }, ({ path }) => {
          if (path === "@/i18n") {
            return { contents: 'const t = (_k, f) => f; export const useI18n = () => ({ t, language: "en-US" });' };
          }
          if (path === "@/components/MarkdownBody") {
            return {
              contents:
                'import { createElement } from "react"; export const MarkdownBody = ({ children }) => createElement("div", { "data-markdown": "true" }, children);',
            };
          }
          if (path === "@/hooks/usePeerPresence") {
            return {
              contents:
                'export const usePeerPresence = () => new Map([["host-a", { hostId: "host-a", label: "Office", online: true, state: "online" }]]);',
            };
          }
          return {
            contents: `
              globalThis.__mirrorCalls = [];
              globalThis.__mirrorStreams = {};
              globalThis.__mirrorListData = ${JSON.stringify(mirrorList)};
              export function call(method, params) {
                globalThis.__mirrorCalls.push({ method, params });
                if (method === "sessions.mirrorList") return Promise.resolve(globalThis.__mirrorListData);
                if (method === "sessions.mirrorContext") return Promise.resolve(${JSON.stringify(mirrorContext)});
                return Promise.resolve({});
              }
              export function subscribe(topic, key, cb) {
                globalThis.__mirrorStreams[topic] = cb;
                return Promise.resolve(() => {});
              }
            `,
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

const createNodeMock = () => ({
  focus() {},
  querySelectorAll: () => [],
  getClientRects: () => [{}],
  contains: () => false,
  style: {},
});

test("mirror section lists replicas and opens the read-only mirror viewer with paging", async () => {
  const dom = installDomTestEnvironment();
  let root;
  try {
    await act(async () => {
      root = create(
        createElement(MirrorSessionSection, { projects: [{ id: "proj:shared", name: "Demo", roots: [] }] }),
        { createNodeMock },
      );
    });
    const buttons = () => root.root.findAll((n) => n.type === "button");
    const header = buttons().find((b) => b.props["aria-expanded"] !== undefined);
    assert.ok(header, "section header exists");
    assert.equal(header.props["aria-expanded"], true, "expanded by default");
    const row = buttons().find((b) => instText(b).includes("Mirrored session"));
    assert.ok(row, "replica row visible without expanding");
    assert.ok(instText(row).includes("Demo"), "project name shown");
    assert.ok(instText(row).includes("Office"), "origin label shown");

    globalThis.__mirrorCalls.length = 0;
    await act(async () => {
      row.props.onClick();
    });
    const json = JSON.stringify(root.toJSON());
    assert.ok(json.includes("hello mirror"), "mirror transcript rendered");
    assert.ok(json.includes("hi from replica"), "assistant message rendered");
    assert.ok(json.includes("Read-only"), "read-only chip shown");
    assert.ok(!buttons().some((b) => instText(b).includes("Continue on this computer")), "no handoff in mirror mode");
    const ctx = globalThis.__mirrorCalls.find((c) => c.method === "sessions.mirrorContext");
    assert.ok(ctx, "mirrorContext called");
    assert.equal(ctx.params.sessionId, "s1");
    assert.ok(!("hostId" in ctx.params), "local replica read needs no hostId");
    const loadMore = buttons().find((b) => instText(b).includes("Load more"));
    assert.ok(loadMore, "load more present when nextCursor");
    await act(async () => {
      loadMore.props.onClick();
    });
    const ctx2 = globalThis.__mirrorCalls.filter((c) => c.method === "sessions.mirrorContext")[1];
    assert.equal(ctx2.params.cursor, "2", "second page uses the cursor");

    // Stream update empties the section.
    await act(async () => {
      globalThis.__mirrorStreams["sessions.mirrorChanged"]({ sessions: [] });
    });
    assert.equal(root.toJSON(), null, "section hides when no replicas remain");
  } finally {
    dom.restore();
  }
});

test("section stays hidden when there are no replicas", async () => {
  const dom = installDomTestEnvironment();
  globalThis.__mirrorListData = { sessions: [] };
  let root;
  try {
    await act(async () => {
      root = create(createElement(MirrorSessionSection, { projects: [] }), { createNodeMock });
    });
    assert.equal(root.toJSON(), null);
  } finally {
    dom.restore();
    globalThis.__mirrorListData = mirrorList;
  }
});
