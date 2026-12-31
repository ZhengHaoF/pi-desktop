import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import path from "node:path";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "./ui/dom-test-env.mjs";

const stateKey = "__appShellProjectIdentityTest";
const source = (contents) => ({ contents, loader: "js" });
const leaf = (name, tag = name) =>
  `import {createElement} from 'react'; export const ${name} = (props) => createElement('${tag}', props);`;
const mocks = {
  "@/lib/api-client": `export const subscribe = async () => () => {}; export const call = async (method) => method === 'system.home' ? {} : method === 'channels.list' ? {channels: [], bindings: [], statuses: []} : method === 'sessions.getMetadata' ? null : [];`,
  "@/lib/router-compat":
    "export const routerCompat = {replace() {}}; export const readSessionIdFromSearch = () => null;",
  "@/lib/preload": "export const scheduleSettingsConfigPreload = () => () => {};",
  "@/lib/session-performance": "export const beginSessionLoadTrace = () => {};",
  "@/hooks/useSessionList": `export const useSessionList = () => globalThis.${stateKey}.store;`,
  "@/hooks/useSidebarWorkspace": `export const useSidebarWorkspace = () => globalThis.${stateKey}.workspace;`,
  "@/hooks/useDesktopProjects": `export const useDesktopProjects = () => globalThis.${stateKey}.catalog;`,
  "@/hooks/useIsMobile": "export const useIsMobile = () => false;",
  "@/hooks/useGitBranchStatus": "export const useGitBranchStatus = () => null;",
  "@/hooks/useSidebarWidth":
    "export const useSidebarWidth = () => ({sidebarWidth: 260, sidebarResizing: false, startSidebarResize() {}});",
  "@/i18n": "export const useI18n = () => ({language: 'en', t: (_key, fallback) => fallback});",
  "@/hooks/useTheme": "export const useTheme = () => ({isDark: false, toggleTheme() {}});",
  "../hooks/useMcpSettingsRequests": "export const useMcpSettingsRequests = () => {};",
  "./SessionSidebar": leaf("SessionSidebar", "session-sidebar"),
  "./sidebar/WorktreePicker": leaf("WorktreePicker", "worktree-picker"),
  "./ChatWindow": leaf("ChatWindow", "chat-window"),
};
for (const name of [
  "SessionInfoPanel",
  "FileExplorer",
  "FileViewer",
  "TabBar",
  "ProcessPanel",
  "StaticHostingPanel",
  "ChatBranchIndicator",
  "FileTransferDialog",
]) {
  mocks[`./${name}`] = leaf(name);
}
mocks["./SessionProfiler"] =
  `import { createElement, useState } from "react"; let nextInstance = 0; export const SessionProfiler = ({children}) => { const [instance] = useState(() => ++nextInstance); return createElement("session-profiler", {"data-instance": String(instance)}, children); };`;
mocks["./DeferredPanels"] =
  `${leaf("SettingsConfig")} ${leaf("TerminalDock").replace("import {createElement} from 'react';", "")} export const preloadSettingsConfig = () => Promise.resolve(); export const scheduleSettingsConfigPreload = () => () => {};`;
for (const [module, name] of [
  ["./channels/QuickChannelBinding", "QuickChannelBinding"],
  ["./browser/BrowserDock", "BrowserDock"],
  ["./browser/BrowserAuthorizationDialog", "BrowserAuthorizationDialog"],
  ["./herdr/QuickHerdrFleet", "QuickHerdrFleet"],
]) {
  mocks[module] = leaf(name);
}
const { AppShell } = await importTestBundle("app-shell-project-identity", {
  packages: "external",
  stdin: { contents: 'export { AppShell } from "./AppShell.tsx";', resolveDir: import.meta.dirname, loader: "tsx" },
  tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*", "lucide-react"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "app-shell-project-identity-stubs",
      setup(build) {
        build.onResolve({ filter: /.*/ }, ({ path, importer }) => {
          if (path in mocks && (importer.endsWith("AppShell.tsx") || path.startsWith("@/"))) {
            return { path, namespace: "app-shell-project-test" };
          }
        });
        build.onLoad({ filter: /.*/, namespace: "app-shell-project-test" }, ({ path }) => source(mocks[path]));
      },
    },
  ],
});

function project(id) {
  return { id, name: `Project ${id}`, primaryRootId: `${id}-root`, roots: [{ id: `${id}-root`, path: "/shared" }] };
}
function session(id, projectId) {
  return {
    id,
    projectId,
    path: `/sessions/${id}.jsonl`,
    cwd: `/worktrees/${id}`,
    projectRoot: "/shared",
    created: "2026-07-15T09:00:00.000Z",
    modified: "2026-07-15T09:00:00.000Z",
    messageCount: 1,
    firstMessage: id,
    ...(projectId
      ? {
          projectContext: {
            projectId,
            projectName: "Old project name",
            primaryRootId: "old-root",
            roots: [{ id: "old-root", path: "/old-root" }],
          },
        }
      : {}),
  };
}
async function mount(t, workspaceOverrides = {}) {
  const dom = installDomTestEnvironment();
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.localStorage = storage;
  globalThis.window.localStorage = storage;
  globalThis.window.location = { search: "", pathname: "/" };
  const menus = {};
  globalThis.window.piBridge = {
    onMenu: (name, callback) => {
      menus[name] = callback;
      return () => {};
    },
    onBrowserEvent: () => () => {},
    onComputerUseEvent: () => () => {},
    computerUseStopAll: async () => {},
    computerUseRespondAuthorization: async () => {},
  };
  const projects = [project("a"), project("b")];
  const workspace = {
    selectedCwd: null,
    selectedProject: null,
    homeDir: "",
    worktreeState: null,
    worktreeLoadingCwd: null,
    setSelectedCwd() {},
    registerCreatedWorktree() {},
    refreshWorktrees() {},
    ...workspaceOverrides,
  };
  const snapshot = { sessions: [], projectInfoRevision: 0 };
  globalThis[stateKey] = {
    catalog: { projects, ready: true, error: null, refresh() {}, create() {} },
    store: {
      ensureIndexed() {},
      refreshIfDisconnected() {},
      refresh: async () => [],
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
    },
    workspace,
  };
  let renderer;
  t.after(async () => {
    await act(async () => renderer?.unmount());
    delete globalThis[stateKey];
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete globalThis.localStorage;
    dom.restore();
  });
  await act(async () => {
    renderer = create(
      createElement(AppShell, { chatAppearance: {}, chatAppearanceSaving: false, onChatAppearanceChange() {} }),
    );
  });
  return {
    projects,
    menus,
    workspace: () => globalThis[stateKey].workspace,
    sidebar: () => renderer.root.findByType("session-sidebar").props,
    picker: () => renderer.root.findByType("worktree-picker").props,
    pickers: () => renderer.root.findAllByType("worktree-picker"),
    branchIndicator: () => renderer.root.findByType("ChatBranchIndicator").props,
    branchIndicators: () => renderer.root.findAllByType("ChatBranchIndicator"),
    fileExplorers: () => renderer.root.findAllByType("FileExplorer"),
    fileViewers: () => renderer.root.findAllByType("FileViewer"),
    profiler: () => renderer.root.findByType("session-profiler").props,
    chat: () => renderer.root.findByType("chat-window").props,
    // The file panel toggle is the only host button wired to the right panel.
    panelToggle: () =>
      renderer.root.findAll(
        (node) =>
          typeof node.type === "string" &&
          node.type === "button" &&
          node.props["aria-controls"] === "workspace-right-panel",
      )[0],
    panelOpen: () =>
      renderer.root
        .findAll(
          (node) => typeof node.props?.className === "string" && node.props.className.includes("right-panel-container"),
        )[0]
        .props.className.includes("right-panel-open"),
    topbarStyle: () => renderer.root.findAllByType("header")[0].props.style,
    rightNavigationStyle: () => renderer.root.findByProps({ className: "right-panel-navigation" }).props.style,
  };
}

test("new-chat worktree picker updates the draft directory without remounting chat", async (t) => {
  const nextCwd = "/repo/.worktrees/topic";
  let selectedCwd;
  const fixture = await mount(t, {
    selectedCwd: "/repo",
    selectedProject: "/repo",
    homeDir: "/home/test",
    worktreeState: {
      projectRoot: "/repo",
      isGit: true,
      isTopLevel: true,
      worktrees: [
        { path: "/repo", branch: "main", isMain: true },
        { path: nextCwd, branch: "topic", isMain: false },
      ],
    },
    setSelectedCwd(cwd) {
      selectedCwd = cwd;
    },
  });
  await act(async () => fixture.sidebar().onNewSession(null, "/repo"));
  assert.equal(fixture.picker().selectedCwd, "/repo");
  assert.equal(fixture.picker().compact, true);
  const chatInstance = fixture.profiler()["data-instance"];

  await act(async () => fixture.picker().setSelectedCwd(nextCwd));

  assert.equal(selectedCwd, nextCwd);
  assert.equal(fixture.chat().newSessionCwd, nextCwd);
  assert.equal(fixture.profiler()["data-instance"], chatInstance);
});

test("an open session keeps the read-only branch indicator and hides the picker", async (t) => {
  const fixture = await mount(t);
  await act(async () => fixture.sidebar().onSelectSession(session("s1", "a"), true));
  assert.equal(fixture.pickers().length, 0);
  // The indicator answers "where am I" and offers no worktree switching props.
  assert.equal(fixture.branchIndicator().cwd, "/worktrees/s1");
  assert.equal(fixture.branchIndicator().onSelectWorktree, undefined);
});

test("starting a named draft uses the explicit projectId instead of a shared cwd or stale draft", async (t) => {
  const fixture = await mount(t);
  await act(async () => fixture.sidebar().onSelectProject(fixture.projects[0]));
  await act(async () => fixture.sidebar().onNewSession(null, "/shared", "b"));
  assert.equal(fixture.chat().project.id, "b");
  assert.equal(fixture.sidebar().selectedProjectId, "b");
  await act(async () => fixture.sidebar().onNewSession(null, "/shared"));
  assert.equal(fixture.chat().project, null, "a legacy path must not inherit a named draft on the same root");
});

test("restoring B after an A draft updates draft identity, keeps its snapshot, and preserves its worktree for menu new", async (t) => {
  const fixture = await mount(t);
  const restored = session("b-session", "b");
  const snapshot = structuredClone(restored);
  await act(async () => fixture.sidebar().onSelectProject(fixture.projects[0]));
  await act(async () => {
    fixture.sidebar().onSelectSession(restored, true);
    fixture.sidebar().onCwdChange(restored.cwd);
  });
  assert.deepEqual(fixture.chat().session, snapshot);
  assert.equal(fixture.chat().project.id, "b");
  assert.deepEqual(
    fixture.chat().projectRoots.map((root) => root.path),
    ["/old-root"],
  );
  await act(async () => fixture.menus["new-session"]());
  assert.equal(fixture.chat().session, null);
  assert.equal(fixture.chat().project.id, "b");
  assert.equal(fixture.chat().newSessionCwd, restored.cwd);
  assert.deepEqual(restored, snapshot, "restoring and creating a draft must not rewrite historical context");
});

test("selecting an unbound legacy session clears a previous named draft before menu new", async (t) => {
  const fixture = await mount(t);
  const legacy = session("legacy");
  await act(async () => fixture.sidebar().onSelectProject(fixture.projects[0]));
  await act(async () => {
    fixture.sidebar().onSelectSession(legacy);
    fixture.sidebar().onCwdChange(legacy.cwd);
  });
  await act(async () => fixture.menus["new-session"]());
  assert.equal(fixture.chat().project, null);
  assert.equal(fixture.sidebar().selectedProjectId, null);
  assert.equal(fixture.chat().newSessionCwd, legacy.cwd);
});

test("an open file panel belongs to its conversation and does not follow the user", async (t) => {
  const fixture = await mount(t);
  await act(async () => fixture.sidebar().onSelectSession(session("s1", "a")));
  await act(async () => fixture.panelToggle().props.onClick());
  assert.equal(fixture.panelOpen(), true);

  await act(async () => fixture.sidebar().onSelectSession(session("s2", "a")));
  assert.equal(fixture.panelOpen(), false, "the next conversation inherits no open panel");

  await act(async () => fixture.sidebar().onSelectSession(session("s1", "a")));
  assert.equal(fixture.panelOpen(), true, "returning restores what this conversation had open");
});

test("pure-remote project uses sessionCwd for chat, hides local git controls, and browses remote roots", async (t) => {
  const remoteProject = {
    id: "remote-1",
    name: "Server",
    primaryRootId: "r1",
    roots: [{ id: "r1", path: "C:\\server", hostId: "host-b" }],
    sessionCwd: "/data/remote-workspaces/remote-1",
    shared: true,
    ownerHostId: "host-b",
    revision: 1,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
  };
  const fixture = await mount(t);
  await act(async () => fixture.sidebar().onSelectProject(remoteProject));
  assert.equal(fixture.chat().newSessionCwd, "/data/remote-workspaces/remote-1");
  assert.equal(fixture.chat().project.id, "remote-1");
  assert.equal(fixture.pickers().length, 0);
  assert.equal(fixture.branchIndicators().length, 0);
  assert.equal(fixture.fileExplorers().length, 1);
  assert.equal(fixture.fileExplorers()[0].props.remoteOnly, true);
  assert.deepEqual(fixture.fileExplorers()[0].props.projectRoots, remoteProject.roots);

  await act(async () => fixture.fileExplorers()[0].props.onOpenFile("C:/server/src/app.ts", "app.ts", "host-b"));
  assert.equal(fixture.fileViewers().length, 1);
  assert.equal(fixture.fileViewers()[0].props.hostId, "host-b");
  assert.equal(fixture.fileViewers()[0].props.filePath, "C:/server/src/app.ts");
});

test("top bars reserve space for both fixed right-side buttons", async (t) => {
  const fixture = await mount(t);
  // Closed right panel: both fixed buttons float over the chat top bar.
  assert.equal(fixture.topbarStyle().paddingRight, 94);

  await act(async () => fixture.panelToggle().props.onClick());
  assert.equal(fixture.panelOpen(), true);
  // Open right panel: the fixed buttons float over the right panel navigation instead.
  assert.equal(fixture.topbarStyle().paddingRight, 8);
  assert.equal(fixture.rightNavigationStyle().paddingRight, 94);
});
