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
  bodySearchScopes: [],
  bodySearchMatches: new Map(),
  bodySearchEnabled: false,
  mirrorSessions: [],
  peerPresence: [],
};

// The virtualized api-client module cannot see this file's scope once bundled;
// it reaches the log through globalThis instead.
globalThis.__sidebarBulkRpc = rpc;

const virtualModules = {
  "@/hooks/usePeerPresence": `export function usePeerPresence() { return new Map(globalThis.__sidebarBulkRpc.peerPresence); }`,
  "@/hooks/usePeerActivity": `export function usePeerActivity() { return new Map(); }`,
  "@/hooks/useMirrorSessions": `export function useMirrorSessions() { return { sessions: globalThis.__sidebarBulkRpc.mirrorSessions, refresh: () => {} }; }`,
  "@/components/MarkdownBody": `import {createElement} from "react"; export const MarkdownBody = ({children}) => createElement("div", null, children);`,
  "@/hooks/useSessionBodySearch": `export function useSessionBodySearch(sessions, query, enabled) {
    globalThis.__sidebarBulkRpc.bodySearchScopes.push(sessions.map((session) => session.id));
    globalThis.__sidebarBulkRpc.bodySearchEnabled = enabled;
    const matches = new Map();
    if (enabled && query.trim()) {
      for (const session of sessions) {
        const snippet = globalThis.__sidebarBulkRpc.bodySearchMatches.get(session.id);
        if (snippet) matches.set(session.id, snippet);
      }
    }
    return { matches, pending: false, incomplete: false };
  }`,
  "@/lib/api-client": `export function call(method, params) {
    if (method === "sessions.delete") globalThis.__sidebarBulkRpc.deletes.push({ id: params.id, force: params.force ?? false });
    return Promise.resolve({});
  }
  export function subscribeRunning() { return Promise.resolve(() => {}); }
  export function listModels() { return Promise.resolve({ models: [], defaultModel: null, nameMap: {}, imageInputs: {}, thinkingLevels: {}, thinkingLevelMaps: {}, catalog: { source: "cache", refreshed: false, aborted: false, warnings: [] } }); }
  export function listScheduledTasks() { return Promise.resolve({ tasks: [] }); }
  export function upsertScheduledTask() { return Promise.resolve({ tasks: [] }); }
  export function deleteScheduledTask() { return Promise.resolve({ tasks: [] }); }
  export function setScheduledTaskEnabled() { return Promise.resolve({ tasks: [] }); }
  export function runScheduledTaskNow() { return Promise.resolve({ result: { taskId: "", outcome: "ok", startedAt: 0, finishedAt: 0 } }); }
  export function subscribeScheduledTasksChanged() { return Promise.resolve(() => {}); }`,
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
  "@/hooks/usePinnedSidebarItems": `const empty = new Set();
  export function usePinnedSidebarItems() {
    return { pinnedSessionIds: empty, pinnedSessions: [], toggleSessionPinned() {}, isProjectPinned: () => false, toggleProjectPinned() {} };
  }`,
  "@/lib/known-projects": `export function addKnownProjectRoot(previous, root) {
    return previous.includes(root) ? previous : [...previous, root];
  }
  export function loadKnownProjectRoots() { return []; }
  export function pruneKnownProjectRoots(previous) { return previous; }
  export function removeKnownProjectRoot(previous, root) { return previous.filter((r) => r !== root); }
  export function saveKnownProjectRoots() {}`,
  "@/lib/desktop-projects": `export function primaryProjectPath(project) {
    return (project.roots.find((root) => root.id === project.primaryRootId) ?? project.roots[0])?.path ?? "";
  }
  export function localPrimaryProjectPath(project) {
    const root = project.roots.find((entry) => entry.id === project.primaryRootId) ?? project.roots[0];
    return root && !root.hostId ? root.path : "";
  }
  export function sessionBelongsToProject(session, projectId, legacyRoot) {
    if (projectId) return session.projectId === projectId;
    return !session.projectId && !!legacyRoot;
  }`,
};

// Pure leaf modules load from disk: virtualizing them would strip the exports
// the tree renderers actually call (display titles, formatting, path compare).
const realModules = new Set([
  "@/i18n",
  "@/lib/draft-store",
  "@/lib/session-list",
  "@/lib/locale-format",
  "@/lib/session-sidebar-state",
  "@/lib/session-list-store",
  "@/lib/types",
  "@/lib/display-path",
  "@/lib/clipboard",
  "@/lib/app-version",
  "@/lib/browser-occlusion",
]);

const { SessionSidebar } = await importTestBundle("session-sidebar-bulk", {
  packages: "external",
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
        build.onResolve({ filter: /^@\/(i18n|hooks|lib|components\/MarkdownBody)/ }, ({ path }) => {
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

async function mount(t, { sessions, runningSessionIds = [], sidebarProps = {} } = {}) {
  const dom = installDomTestEnvironment();
  globalThis.window.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  globalThis.window.piBridge = {};

  rpc.deletes = [];
  rpc.bodySearchScopes = [];
  rpc.bodySearchMatches = new Map();
  rpc.bodySearchEnabled = false;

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
        projects: [],
        projectsReady: true,
        projectError: null,
        onRetryProjects: () => {},
        selectedProjectId: null,
        onSelectProject: () => {},
        onCreateProject: () => Promise.reject(new Error("not used in bulk tests")),
        sessionList: store,
        ...sidebarProps,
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
  // Session-row checkboxes only — search scope uses buttons, not checkboxes.
  const checkboxes = () =>
    renderer.root
      .findAll((node) => node.type === "input" && node.props.type === "checkbox")
      .filter((node) => node.props["aria-label"]?.startsWith("Select "));
  const toggleCheckbox = async (index) => {
    await act(async () => {
      void checkboxes()[index].props.onChange({ target: { checked: true } });
    });
  };
  // "recent" and "older" date groups start collapsed; tests that need every
  // session row visible expand them through their toggle buttons.
  const expandDateGroups = async () => {
    const toggles = renderer.root
      .findAll((node) => node.type === "button" && node.props["aria-controls"]?.startsWith("project-date-group-list-"))
      .filter((node) => node.props["aria-expanded"] === false);
    for (const node of toggles) {
      await act(async () => node.props.onClick());
    }
  };
  return { renderer, click, checkboxes, toggleCheckbox, expandDateGroups };
}

test("a pending session joins its only known project instead of rendering a duplicate path group", async (t) => {
  const root = "/workspace/MXOP-KFT-非加密";
  const project = {
    id: "a",
    name: "MXOP-KFT-非加密",
    primaryRootId: "a-root",
    roots: [{ id: "a-root", path: root }],
  };
  const sessions = [
    { ...session("bound"), cwd: root, projectRoot: root, projectId: "a" },
    { ...session("pending"), cwd: root, projectRoot: root },
  ];
  const fixture = await mount(t, { sessions, sidebarProps: { projects: [project] } });
  const groups = fixture.renderer.root.findAll(
    (node) => typeof node.type === "function" && node.type.name === "ProjectSessionGroup",
  );

  assert.equal(groups.length, 1);
  assert.equal(groups[0].props.projectKey, "a");
  assert.deepEqual(
    groups[0].props.nodes.map((node) => node.session.id),
    ["bound", "pending"],
  );
});

test("search scope segmented control toggles message-body search", async (t) => {
  const fixture = await mount(t, { sessions: [session("one")] });
  const scopeButton = (value) =>
    fixture.renderer.root.find((node) => node.type === "button" && node.props["data-search-scope"] === value);

  const defaultScope = scopeButton("false");
  const bodyScope = scopeButton("true");
  assert.equal(defaultScope.props["aria-pressed"], true);
  assert.equal(bodyScope.props["aria-pressed"], false);

  await act(async () => bodyScope.props.onClick());
  assert.equal(defaultScope.props["aria-pressed"], false);
  assert.equal(bodyScope.props["aria-pressed"], true);
  assert.equal(rpc.bodySearchEnabled, true);

  await act(async () => defaultScope.props.onClick());
  assert.equal(defaultScope.props["aria-pressed"], true);
  assert.equal(bodyScope.props["aria-pressed"], false);
  assert.equal(rpc.bodySearchEnabled, false);
});

test("aggregated body search covers other projects and forwards match snippets", async (t) => {
  const project = (id, root) => ({
    id,
    name: id,
    primaryRootId: `${id}-root`,
    roots: [{ id: `${id}-root`, path: root }],
  });
  const projects = [project("a", "/workspace/a"), project("b", "/workspace/b")];
  const sessions = [
    {
      ...session("current"),
      cwd: "/workspace/a",
      projectRoot: "/workspace/a",
      projectId: "a",
      modified: new Date().toISOString(),
    },
    {
      ...session("other"),
      cwd: "/workspace/b",
      projectRoot: "/workspace/b",
      projectId: "b",
      modified: new Date().toISOString(),
    },
  ];
  const fixture = await mount(t, { sessions, sidebarProps: { projects, selectedProjectId: "a" } });
  rpc.bodySearchMatches.set("other", "needle snippet");

  await act(async () => {
    const bodyScope = fixture.renderer.root.find(
      (node) => node.type === "button" && node.props["data-search-scope"] === "true",
    );
    bodyScope.props.onClick();
  });
  await act(async () => {
    const input = fixture.renderer.root.find((node) => node.type === "input" && node.props.type === "search");
    input.props.onChange({ target: { value: "needle" } });
  });

  const otherGroup = fixture.renderer.root
    .findAll((node) => typeof node.type === "function" && node.type.name === "ProjectSessionGroup")
    .find((node) => node.props.projectKey === "b");
  assert.ok(otherGroup, "body match outside the selected project must remain visible");
  assert.deepEqual(
    otherGroup.props.nodes.map((node) => node.session.id),
    ["other"],
  );
  assert.equal(otherGroup.props.snippets?.get("other"), "needle snippet");
  const otherItem = otherGroup.find(
    (node) =>
      typeof node.type === "function" && node.type.name === "SessionTreeItem" && node.props.node.session.id === "other",
  );
  assert.equal(otherItem.props.snippets?.get("other"), "needle snippet");
  assert.ok(
    rpc.bodySearchScopes.some((ids) => ids.includes("current") && ids.includes("other")),
    "aggregated body search must query every visible project",
  );
});

test("aggregated named projects sharing a root keep separate names, sessions, and new-session identities", async (t) => {
  const project = (id, name) => ({
    id,
    name,
    primaryRootId: `${id}-root`,
    roots: [{ id: `${id}-root`, path: "/workspace/shared" }],
  });
  const projects = [project("a", "Project Alpha"), project("b", "Project Beta")];
  const sessions = [
    { ...session("a-session"), cwd: "/workspace/shared", projectRoot: "/workspace/shared", projectId: "a" },
    { ...session("b-session"), cwd: "/workspace/shared", projectRoot: "/workspace/shared", projectId: "b" },
    { ...session("legacy-session"), cwd: "/workspace/shared", projectRoot: "/workspace/shared" },
  ];
  const started = [];
  const fixture = await mount(t, {
    sessions,
    sidebarProps: {
      projects,
      selectedProjectId: "b",
      onNewSession: (_id, cwd, projectId) => started.push({ cwd, projectId }),
    },
  });
  const groups = fixture.renderer.root.findAll(
    (node) => typeof node.type === "function" && node.type.name === "ProjectSessionGroup",
  );
  assert.equal(groups.length, 3);
  const alpha = groups.find((node) => node.props.projectKey === "a");
  const beta = groups.find((node) => node.props.projectKey === "b");
  const legacy = groups.find((node) => node.props.projectKey === "/workspace/shared");
  assert.equal(alpha.props.projectName, "Project Alpha");
  assert.equal(beta.props.projectName, "Project Beta");
  assert.deepEqual(
    alpha.props.nodes.map((node) => node.session.id),
    ["a-session"],
  );
  assert.deepEqual(
    beta.props.nodes.map((node) => node.session.id),
    ["b-session"],
  );
  assert.deepEqual(
    legacy.props.nodes.map((node) => node.session.id),
    ["legacy-session"],
  );
  await act(async () => {
    beta.props.onNewSessionInProject();
  });
  await act(async () => {
    alpha.props.onNewSessionInProject();
  });
  await act(async () => {
    legacy.props.onNewSessionInProject();
  });
  assert.deepEqual(started, [
    { cwd: "/workspace/shared", projectId: "b" },
    { cwd: "/workspace/shared", projectId: "a" },
    { cwd: "/workspace/shared", projectId: undefined },
  ]);
});

test("aggregated time groups keep fork trees together and collapse independently per project", async (t) => {
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const modifiedDaysAgo = (days) => {
    const date = new Date(now);
    date.setDate(date.getDate() - days);
    return date.toISOString();
  };
  const datedSession = (id, days, projectRoot = "/project") => ({
    ...session(id, projectRoot),
    modified: modifiedDaysAgo(days),
  });
  const fixture = await mount(t, {
    sessions: [
      datedSession("older-root", 10),
      { ...datedSession("today-fork", 0), parentSessionId: "older-root" },
      datedSession("recent-root", 2),
      datedSession("today-first", 0),
      datedSession("today-second", 0),
      datedSession("other-today", 0, "/other"),
    ],
  });
  const projectGroup = (root) =>
    fixture.renderer.root
      .findAll((node) => typeof node.type === "function" && node.type.name === "ProjectSessionGroup")
      .find((node) => node.props.projectRoot === root);
  const dateSection = (root, dateGroup) =>
    projectGroup(root).findAll(
      (node) => node.type === "section" && node.props["aria-labelledby"]?.endsWith(`-${dateGroup}`),
    )[0];
  const sessionIds = (container, depth) =>
    container
      .findAll(
        (node) => typeof node.type === "function" && node.type.name === "SessionTreeItem" && node.props.depth === depth,
      )
      .map((node) => node.props.node.session.id);
  const toggleDateGroup = async (root, dateGroup) => {
    const button = dateSection(root, dateGroup).findAll(
      (node) => node.type === "button" && node.props["aria-controls"]?.endsWith(`-${dateGroup}`),
    )[0];
    await act(async () => button.props.onClick());
  };

  // "recent" and "older" start collapsed; expand them to inspect their rows.
  await toggleDateGroup("/project", "recent");
  await toggleDateGroup("/project", "older");
  assert.deepEqual(
    projectGroup("/project")
      .findAll((node) => node.type === "section" && node.props["aria-labelledby"]?.startsWith("project-date-group-"))
      .map((node) => node.props["aria-labelledby"].split("-").at(-1)),
    ["today", "recent", "older"],
  );
  assert.deepEqual(sessionIds(dateSection("/project", "today"), 0), ["today-first", "today-second"]);
  assert.deepEqual(sessionIds(dateSection("/project", "recent"), 0), ["recent-root"]);
  assert.deepEqual(sessionIds(dateSection("/project", "older"), 0), ["older-root"]);
  assert.deepEqual(sessionIds(dateSection("/project", "older"), 1), ["today-fork"]);
  assert.deepEqual(
    projectGroup("/other")
      .findAll((node) => node.type === "section" && node.props["aria-labelledby"]?.startsWith("project-date-group-"))
      .map((node) => node.props["aria-labelledby"].split("-").at(-1)),
    ["today"],
    "projects omit empty date groups",
  );

  await toggleDateGroup("/project", "today");
  assert.equal(dateSection("/project", "today").findByType("button").props["aria-expanded"], false);
  assert.deepEqual(sessionIds(dateSection("/project", "today"), 0), []);
  assert.deepEqual(sessionIds(dateSection("/project", "recent"), 0), ["recent-root"]);
  assert.deepEqual(sessionIds(dateSection("/other", "today"), 0), ["other-today"]);
  await toggleDateGroup("/project", "today");
  assert.deepEqual(sessionIds(dateSection("/project", "today"), 0), ["today-first", "today-second"]);
});

test("aggregated time group collapse preserves bulk selection across date groups", async (t) => {
  const now = new Date();
  const older = new Date(now);
  older.setDate(older.getDate() - 10);
  const navigated = [];
  const fixture = await mount(t, {
    sessions: [
      { ...session("today"), modified: now.toISOString() },
      { ...session("older"), modified: older.toISOString() },
    ],
    sidebarProps: { onSelectSession: (value) => navigated.push(value) },
  });
  await fixture.click("Manage sessions in bulk");
  // "older" starts collapsed; expand it so both sessions get checkboxes.
  const olderGroupButton = () =>
    fixture.renderer.root.findAll(
      (node) => node.type === "button" && node.props["aria-controls"] === "project-date-group-list-/project-older",
    )[0];
  await act(async () => olderGroupButton().props.onClick());
  assert.equal(fixture.checkboxes().length, 2);
  await fixture.toggleCheckbox(0);
  const todayGroupButton = () =>
    fixture.renderer.root.findAll(
      (node) => node.type === "button" && node.props["aria-controls"] === "project-date-group-list-/project-today",
    )[0];
  await act(async () => todayGroupButton().props.onClick());
  assert.equal(fixture.checkboxes().length, 1);
  await fixture.toggleCheckbox(0);
  await act(async () => todayGroupButton().props.onClick());
  assert.equal(fixture.checkboxes().length, 2);
  assert.ok(fixture.checkboxes().every((node) => node.props.checked));
  assert.deepEqual(navigated, []);
  await fixture.click("Delete (2)");
  await fixture.click("Delete");
  assert.deepEqual(rpc.deletes.map((entry) => entry.id).sort(), ["older", "today"]);
});

test("bulk mode selects, confirms, and deletes the checked sessions", async (t) => {
  const sessions = [session("one"), session("two"), session("three")];
  const fixture = await mount(t, { sessions });
  await fixture.click("Manage sessions in bulk");
  await fixture.expandDateGroups();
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
  await fixture.expandDateGroups();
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
  await fixture.expandDateGroups();
  await fixture.toggleCheckbox(0);
  await fixture.click("Delete (1)");
  assert.deepEqual(rpc.deletes, []);
});

test("interconnected projects split into top section, show Joint/Remote badges, and merge mirrored sessions inline", async (t) => {
  rpc.peerPresence = [["host-b", { hostId: "host-b", label: "Workstation-B", online: true, state: "online" }]];
  rpc.mirrorSessions = [
    {
      sessionId: "mirror-1",
      projectId: "joint-1",
      originHostId: "host-b",
      name: "Peer follow-up",
      firstMessage: "Peer follow-up",
      messageCount: 4,
      size: 1200,
      modified: new Date().toISOString(),
      state: "synced",
    },
  ];
  t.after(() => {
    rpc.peerPresence = [];
    rpc.mirrorSessions = [];
  });
  const projects = [
    {
      id: "joint-1",
      name: "JointRepo",
      primaryRootId: "r-local",
      shared: true,
      roots: [
        { id: "r-local", path: "/workspace/joint" },
        { id: "r-remote", path: "D:\\remote\\joint", hostId: "host-b" },
      ],
    },
    {
      id: "remote-1",
      name: "RemoteOnlyRepo",
      primaryRootId: "r-only",
      shared: true,
      sessionCwd: "/data/remote-workspaces/remote-1",
      roots: [{ id: "r-only", path: "D:\\remote\\only", hostId: "host-b" }],
    },
    {
      id: "local-1",
      name: "LocalOnlyRepo",
      primaryRootId: "r-l",
      roots: [{ id: "r-l", path: "/workspace/local" }],
    },
  ];
  const opened = [];
  const fixture = await mount(t, {
    sessions: [
      { ...session("local-s"), cwd: "/workspace/joint", projectRoot: "/workspace/joint", projectId: "joint-1" },
      { ...session("pure-local-s"), cwd: "/workspace/local", projectRoot: "/workspace/local", projectId: "local-1" },
    ],
    sidebarProps: {
      projects,
      selectedProjectId: "joint-1",
      onSelectSession: (selected) => opened.push(selected),
    },
  });

  const sections = fixture.renderer.root.findAll(
    (node) => node.type === "section" && node.props["data-project-section"],
  );
  assert.deepEqual(
    sections.map((s) => s.props["data-project-section"]),
    ["interconnected", "local"],
    "interconnected projects group at the top above local projects",
  );
  const fullText = JSON.stringify(fixture.renderer.toJSON());
  assert.match(fullText, /Joint/);
  assert.match(fullText, /Remote/);
  assert.match(fullText, /Peer follow-up/);
  assert.match(fullText, /Workstation-B/);
  assert.doesNotMatch(fullText, /Shared sessions/);

  const textOf = (node) =>
    typeof node === "string"
      ? node
      : typeof node === "number"
        ? String(node)
        : Array.isArray(node?.children)
          ? node.children.map(textOf).join("")
          : "";
  const mirrorButton = fixture.renderer.root
    .findAll((node) => node.type === "button")
    .find((node) => textOf(node).includes("Peer follow-up"));
  assert.ok(mirrorButton, "merged mirror session button should render inside project tree");
  await act(async () => {
    mirrorButton.props.onClick({ ctrlKey: false, metaKey: false });
  });
  assert.equal(opened[0]?.id, "mirror-1");
  assert.equal(opened[0]?.isMirror, true);
  assert.equal(opened[0]?.cwd, "/workspace/joint");
});

test("aggregated group activates when it contains the open session even if the session has no projectId", async (t) => {
  const projects = [{ id: "a", name: "a", primaryRootId: "a-root", roots: [{ id: "a-root", path: "/workspace/a" }] }];
  // Grouped under project "a" by root, but the session itself carries no
  // projectId, so projectId equality alone would leave the group inactive
  // while its session is the one on screen.
  const orphan = { ...session("orphan", "/workspace/a"), projectId: null };
  const fixture = await mount(t, {
    sessions: [orphan],
    sidebarProps: { projects, selectedSessionId: "orphan", selectedProjectId: null },
  });
  const group = fixture.renderer.root
    .findAll((node) => typeof node.type === "function" && node.type.name === "ProjectSessionGroup")
    .find((node) => node.props.projectId === "a");
  assert.ok(group, "project a group renders");
  assert.equal(group.props.isActive, true, "group holding the open session is active despite null projectId");
});
