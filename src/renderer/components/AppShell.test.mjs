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
  "@/hooks/useDesktopProjects": `export const useDesktopProjects = () => globalThis.${stateKey}.catalog;`,
  "@/hooks/useIsMobile": "export const useIsMobile = () => false;",
  "@/hooks/useGitBranchStatus": "export const useGitBranchStatus = () => null;",
  "@/hooks/useSidebarWidth":
    "export const useSidebarWidth = () => ({sidebarWidth: 260, sidebarResizing: false, startSidebarResize() {}});",
  "@/i18n": "export const useI18n = () => ({language: 'en', t: (_key, fallback) => fallback});",
  "@/hooks/useTheme": "export const useTheme = () => ({isDark: false, toggleTheme() {}});",
  "../hooks/useMcpSettingsRequests": "export const useMcpSettingsRequests = () => {};",
  "./SessionSidebar": leaf("SessionSidebar", "session-sidebar"),
  "./ChatWindow": leaf("ChatWindow", "chat-window"),
};
for (const name of [
  "SessionInfoPanel",
  "FileExplorer",
  "FileViewer",
  "TabBar",
  "ProcessPanel",
  "ChatBranchIndicator",
]) {
  mocks[`./${name}`] = leaf(name);
}
mocks["./SessionProfiler"] = "export const SessionProfiler = ({children}) => children;";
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
async function mount(t) {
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
  };
  const projects = [project("a"), project("b")];
  globalThis[stateKey] = {
    catalog: { projects, ready: true, error: null, refresh() {}, create() {} },
    store: { ensureIndexed() {}, refreshIfDisconnected() {}, refresh: async () => [] },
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
    sidebar: () => renderer.root.findByType("session-sidebar").props,
    chat: () => renderer.root.findByType("chat-window").props,
  };
}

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
