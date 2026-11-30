import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "./ui/dom-test-env.mjs";

// Bulk-manage flow through the real SessionSidebar: enter bulk mode, check
// sessions, confirm the dialog, and watch sessions.delete come out. RPC and
// storage-heavy hooks are virtualized; the tree/group renderers stay real.

const session = (id, projectRoot = "/project") => ({
  id,
  name: id,
  cwd: projectRoot,
  projectRoot,
  path: `/${id}`,
  created: "2026-10-01T00:00:00Z",
  modified: "2026-10-01T00:00:00Z",
  messageCount: 1,
  firstMessage: id,
});

const rpc = {
  deletes: [],
};

// The virtualized api-client module cannot see this file's scope once bundled;
// it reaches the log through globalThis instead.
globalThis.__sidebarBulkRpc = rpc;

const virtualModules = {
  "@/hooks/useSessionBodySearch": `export function useSessionBodySearch(sessions, query, enabled) {
    return { matches: new Map(), pending: false, incomplete: false };
  }`,
  "@/lib/api-client": `export function call(method, params) {
    if (method === "sessions.delete") globalThis.__sidebarBulkRpc.deletes.push({ id: params.id, force: params.force ?? false });
    return Promise.resolve({});
  }
  export function subscribeRunning() { return Promise.resolve(() => {}); }`,
  "@/lib/unread-session-storage": `export function loadUnreadSessionIds() { return new Set(); }
  export function saveUnreadSessionIds() {}`,
  "@/hooks/useSidebarWorkspace": `export function useSidebarWorkspace({ allSessions, selectedCwd, onCwdChange }) {
    return {
      selectedCwd: selectedCwd ?? allSessions[0]?.cwd ?? null,
      setSelectedCwd: (cwd) => { if (onCwdChange) onCwdChange(cwd); },
      selectedProject: selectedCwd ?? allSessions[0]?.cwd ?? null,
      homeDir: "/home",
      worktreeState: null,
      worktreeLoadingCwd: false,
      registerCreatedWorktree: () => {},
      refreshWorktrees: () => {},
      projectWorktreesRevision: 0,
      getProjectWorktrees: () => null,
      ensureProjectWorktrees: () => {},
    };
  }
  export function getRecentProjects(sessions) {
    const roots = [];
    for (const s of sessions) if (s.projectRoot && !roots.includes(s.projectRoot)) roots.push(s.projectRoot);
    return roots;
  }`,
  "@/hooks/useSessionListMode": `export function useSessionListMode() { return { mode: "aggregated", update: () => Promise.resolve() }; }`,
  "@/lib/known-projects": `export function addKnownProjectRoot(previous, root) {
    return previous.includes(root) ? previous : [...previous, root];
  }
  export function loadKnownProjectRoots() { return []; }
  export function pruneKnownProjectRoots(previous) { return previous; }
  export function removeKnownProjectRoot(previous, root) { return previous.filter((r) => r !== root); }
  export function saveKnownProjectRoots() {}`,
};

// Pure leaf modules load from disk: virtualizing them would strip the exports
// the tree renderers actually call (display titles, formatting, path compare).
const realModules = new Set([
  "@/i18n",
  "@/lib/session-list",
  "@/lib/locale-format",
  "@/lib/session-sidebar-state",
  "@/lib/session-list-store",
  "@/lib/types",
  "@/lib/display-path",
  "@/lib/clipboard",
  "@/lib/app-version",
]);

const { SessionSidebar } = await importTestBundle("session-sidebar-bulk", {
  stdin: {
    contents: 'export { SessionSidebar } from "./SessionSidebar.tsx";',
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*", "lucide-react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "sidebar-bulk-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\/(i18n|hooks|lib)/ }, ({ path }) => {
          if (realModules.has(path)) return undefined; // let tsconfig paths resolve it
          return { path, namespace: "sidebar-bulk" };
        });
        build.onLoad({ filter: /.*/, namespace: "sidebar-bulk" }, ({ path }) => {
          const contents = virtualModules[path];
          if (contents) return { loader: "js", contents };
          throw new Error(`Unexpected virtual module: ${path}`);
        });
      },
    },
  ],
});

async function mount(t, { sessions, runningSessionIds = [] } = {}) {
  const dom = installDomTestEnvironment();
  globalThis.window.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  globalThis.window.piBridge = {};

  rpc.deletes = [];

  // Minimal SessionListStore stand-in with the real subscribe/applyChange shape.
  const listeners = new Set();
  const deletedListeners = new Set();
  // useSyncExternalStore requires a cached snapshot object.
  const snapshot = {
    sessions,
    runningSessionIds,
    waitingSessionIds: [],
    loading: false,
    error: null,
    live: true,
    projectInfoRevision: 0,
  };
  const store = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeDeleted: (listener) => {
      deletedListeners.add(listener);
      return () => deletedListeners.delete(listener);
    },
    refresh: () => Promise.resolve(),
    refreshIfDisconnected: () => {},
    applyChange: (event) => {
      if (event.deleted) {
        for (const listener of [...deletedListeners]) listener(event.sessionId);
      }
    },
    getSnapshot: () => snapshot,
  };

  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    dom.restore();
  });

  await act(async () => {
    renderer = create(
      createElement(SessionSidebar, {
        selectedSessionId: null,
        onSelectSession: () => {},
        onNewSession: () => {},
        sessionList: store,
      }),
    );
  });

  const text = (node) => (typeof node === "string" ? node : (node.children?.map(text).join("") ?? ""));
  // Exact label first (toolbar "Delete (2)" vs dialog "Delete"); falls back to
  // title-based lookup for icon-only buttons.
  const button = (label) =>
    renderer.root.findAll(
      (node) =>
        node.type === "button" &&
        typeof node.props.onClick === "function" &&
        (node.props.title === label || text(node) === label),
    );
  const click = async (label) => {
    let nodes = button(label);
    if (nodes.length === 0) {
      nodes = renderer.root.findAll(
        (node) => node.type === "button" && typeof node.props.onClick === "function" && text(node).includes(label),
      );
    }
    assert.ok(nodes.length >= 1, `no button found for ${label}`);
    const node = nodes[0];
    await act(async () => {
      void node.props.onClick({ stopPropagation() {}, preventDefault() {} });
    });
  };
  // Session-row checkboxes only — the "include message text" search option is
  // also an input[type=checkbox] and must not be counted.
  const checkboxes = () =>
    renderer.root
      .findAll((node) => node.type === "input" && node.props.type === "checkbox")
      .filter((node) => node.props["aria-label"]?.startsWith("Select "));
  const toggleCheckbox = async (index) => {
    await act(async () => {
      void checkboxes()[index].props.onChange({ target: { checked: true } });
    });
  };
  return { renderer, click, checkboxes, toggleCheckbox };
}

test("bulk mode selects, confirms, and deletes the checked sessions", async (t) => {
  const sessions = [session("one"), session("two"), session("three")];
  const fixture = await mount(t, { sessions });
  await fixture.click("Manage sessions in bulk");
  assert.equal(fixture.checkboxes().length, 3, "every session row gets a checkbox");
  await fixture.toggleCheckbox(0);
  await fixture.toggleCheckbox(2);
  await fixture.click("Delete (2)");
  // The confirm dialog's danger button is the only Delete-titled one now.
  await fixture.click("Delete");
  // The deletion loop continues off the confirm promise; flush its microtask
  // chain before asserting on the RPC log.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(
    rpc.deletes.map((entry) => entry.id),
    ["one", "three"],
  );
  for (const entry of rpc.deletes) {
    assert.equal(entry.force, false, "bulk delete must not force-stop sessions");
  }
});

test("running sessions are skipped and reported, never force-deleted", async (t) => {
  const sessions = [session("idle"), session("busy")];
  const fixture = await mount(t, { sessions, runningSessionIds: ["busy"] });
  await fixture.click("Manage sessions in bulk");
  await fixture.toggleCheckbox(0);
  await fixture.toggleCheckbox(1);
  await fixture.click("Delete (2)");
  await fixture.click("Delete");
  assert.deepEqual(
    rpc.deletes.map((entry) => entry.id),
    ["idle"],
    "the running session is kept out of the deletion batch",
  );
});

test("a bulk selection of only running sessions never reaches sessions.delete", async (t) => {
  const sessions = [session("busy")];
  const fixture = await mount(t, { sessions, runningSessionIds: ["busy"] });
  await fixture.click("Manage sessions in bulk");
  await fixture.toggleCheckbox(0);
  await fixture.click("Delete (1)");
  assert.deepEqual(rpc.deletes, []);
});
