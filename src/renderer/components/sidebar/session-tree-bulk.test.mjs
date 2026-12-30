import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";

const { SessionTreeItem } = await importTestBundle("session-tree-bulk", {
  packages: "external",
  stdin: {
    contents: 'export { SessionTreeItem, buildSessionTree } from "./SessionTree.tsx";',
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*", "lucide-react"],
  plugins: [
    {
      name: "tree-bulk-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\/(i18n|lib\/api-client)$/ }, ({ path }) => ({ path, namespace: "tree-bulk" }));
        build.onLoad({ filter: /.*/, namespace: "tree-bulk" }, ({ path }) => ({
          loader: "js",
          contents:
            path === "@/i18n"
              ? 'const t = (_key, fallback) => fallback; export const useI18n = () => ({t, language: "en-US"});'
              : "export function call() { return Promise.resolve({}); }",
        }));
      },
    },
  ],
});

const session = (id) => ({
  id,
  name: id,
  cwd: "/project",
  projectRoot: "/project",
  path: `/${id}`,
  created: "2026-10-01T00:00:00Z",
  modified: "2026-10-01T00:00:00Z",
  messageCount: 1,
  firstMessage: id,
});

function makeNode(id) {
  return { session: session(id), children: [] };
}

async function mountTree(
  t,
  { selectionMode, selectedSessionId = null, runningSessionIds = new Set(), unreadSessionIds = new Set() },
) {
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const previous = new Map(
    ["window", "document"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  globalThis.window = {
    innerHeight: 800,
    innerWidth: 1200,
    visualViewport: null,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    cancelAnimationFrame: (timer) => clearTimeout(timer),
  };
  globalThis.document = { addEventListener() {}, removeEventListener() {} };

  const toggled = [];
  const opened = [];
  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
  });

  await act(async () => {
    renderer = create(
      createElement(SessionTreeItem, {
        node: makeNode("one"),
        selectedSessionId,
        runningSessionIds,
        unreadSessionIds,
        onSelectSession: (s) => opened.push(s.id),
        onSessionDeleted: () => {},
        depth: 0,
        selectionMode,
        selectedForBulkIds: selectionMode ? new Set(["one"]) : undefined,
        onToggleBulkSelection: (id) => toggled.push(id),
      }),
    );
  });

  const checkboxes = () => renderer.root.findAll((node) => node.type === "input" && node.props.type === "checkbox");
  // Walk nested elements to text, like the picker test's text() helper.
  const text = (node) => (typeof node === "string" ? node : (node.children?.map(text).join("") ?? ""));
  const rowButtons = () =>
    renderer.root.findAll(
      (node) =>
        node.type === "button" &&
        typeof node.props.onClick === "function" &&
        (node.props.title === "one" || text(node).includes("one")),
    );
  return { renderer, toggled, opened, checkboxes, rowButtons };
}

test("selection mode renders a checkbox and row clicks toggle instead of opening", async (t) => {
  const { toggled, opened, checkboxes, rowButtons } = await mountTree(t, { selectionMode: true });
  assert.equal(checkboxes().length, 1, "selection mode shows one checkbox per row");
  assert.equal(checkboxes()[0].props.checked, true, "the selected id is checked");
  // Clicking the row (its main button) toggles the bulk selection.
  await act(async () => {
    rowButtons()[0].props.onClick();
  });
  assert.deepEqual(toggled, ["one"]);
  assert.deepEqual(opened, [], "selection mode must not open the session");
  // The checkbox itself also toggles through its flattened onChange.
  await act(async () => {
    checkboxes()[0].props.onChange({ target: { checked: false } });
  });
  assert.deepEqual(toggled, ["one", "one"]);
});

test("normal mode keeps the row opening sessions with no checkbox", async (t) => {
  const { toggled, opened, checkboxes, rowButtons } = await mountTree(t, { selectionMode: false });
  assert.equal(checkboxes().length, 0);
  await act(async () => {
    rowButtons()[0].props.onClick();
  });
  assert.deepEqual(opened, ["one"]);
  assert.deepEqual(toggled, []);
});

test("session status uses a fixed centered slot with hover content inset", async (t) => {
  const { renderer, rowButtons } = await mountTree(t, {
    selectionMode: false,
    unreadSessionIds: new Set(["one"]),
  });
  assert.equal(rowButtons()[0].props.style.padding, "0 6px 0 8px");
  const status = renderer.root.findByProps({ className: "session-sidebar-session-status" });
  assert.ok(status.findByProps({ "aria-label": "New session activity" }));
});

test("selected and hover states share the row shell while the main button stays transparent", async (t) => {
  const { renderer, rowButtons } = await mountTree(t, {
    selectionMode: false,
    selectedSessionId: "one",
  });
  const row = renderer.root.findByProps({ className: "session-sidebar-tree-row" });
  assert.equal(row.props["data-selected"], "true");
  assert.equal(row.props["data-bulk-selected"], "false");
  assert.equal(row.props["data-delete-confirm"], "false");
  assert.equal(row.props.style.background, undefined);
  assert.equal(row.props.style.border, undefined);
  assert.match(rowButtons()[0].props.className, /session-sidebar-session-main/);
  assert.equal(rowButtons()[0].props.style.background, undefined);
});
