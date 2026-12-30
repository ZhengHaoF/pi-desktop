import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment } from "../ui/dom-test-env.mjs";

// Mark portaled children with a host node so react-test-renderer can assert
// that row menus escape the sidebar's overflow-hidden clipping ancestors.
const portalMarkerPlugin = {
  name: "mark-react-dom-portals",
  setup(build) {
    build.onResolve({ filter: /^react-dom$/ }, () => ({ path: "react-dom-stub", namespace: "dom-stub" }));
    build.onLoad({ filter: /.*/, namespace: "dom-stub" }, () => ({
      contents: `import { createElement } from "react";
export const createPortal = (children) => createElement("portal", null, children);`,
    }));
  },
};

const { ProjectSessionGroup, SessionTreeItem } = await importTestBundle("sidebar-menus", {
  packages: "external",
  stdin: {
    contents: `export { ProjectSessionGroup } from "./ProjectSessionGroup.tsx";
export { SessionTreeItem } from "./SessionTree.tsx";`,
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  tsconfig: path.join(import.meta.dirname, "../../../../tsconfig.renderer.json"),
  external: ["react", "react-dom", "react-dom/*", "lucide-react"],
  plugins: [
    portalMarkerPlugin,
    {
      name: "sidebar-menu-fixture",
      setup(build) {
        build.onResolve({ filter: /^@\/(i18n|lib\/api-client)$/ }, ({ path }) => ({ path, namespace: "sidebar-menu" }));
        build.onLoad({ filter: /.*/, namespace: "sidebar-menu" }, ({ path }) => ({
          contents:
            path === "@/i18n"
              ? 'const t = (_key, fallback) => fallback; export const useI18n = () => ({ t, language: "en-US" });'
              : "export function call() { return Promise.resolve({}); } export function listModels() { return Promise.resolve({ models: [], defaultModel: null, nameMap: {}, imageInputs: {}, thinkingLevels: {}, thinkingLevelMaps: {}, catalog: { source: 'cache', refreshed: false, aborted: false, warnings: [] } }); } export function listScheduledTasks() { return Promise.resolve({ tasks: [] }); } export function upsertScheduledTask() { return Promise.resolve({ tasks: [] }); } export function deleteScheduledTask() { return Promise.resolve({ tasks: [] }); } export function setScheduledTaskEnabled() { return Promise.resolve({ tasks: [] }); } export function runScheduledTaskNow() { return Promise.resolve({ result: { taskId: '', outcome: 'ok', startedAt: 0, finishedAt: 0 } }); } export function subscribeScheduledTasksChanged() { return Promise.resolve(() => {}); }",
        }));
      },
    },
    {
      name: "sidebar-markdown-stub",
      setup(build) {
        // PeerSessionSection pulls in the viewer's MarkdownBody (katex fonts);
        // these menu tests never render markdown, so keep the bundle light.
        build.onResolve({ filter: /^@\/components\/MarkdownBody$/ }, () => ({ path: "md", namespace: "md-stub" }));
        build.onLoad({ filter: /.*/, namespace: "md-stub" }, () => ({
          loader: "js",
          contents:
            'import {createElement} from "react"; export const MarkdownBody = ({children}) => createElement("div", null, children);',
        }));
      },
    },
  ],
});

function installMenuDom() {
  const dom = installDomTestEnvironment();
  globalThis.window.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.window.piBridge = {};
  globalThis.window.cancelAnimationFrame = () => {};
  return {
    createNodeMock: (element) => ({
      getBoundingClientRect: () => ({ top: 100, left: 300, width: 22, height: 22, bottom: 122, right: 322 }),
      focus() {},
      contains: () => false,
      style: element.props?.style ?? {},
    }),
    restore: () => dom.restore(),
  };
}

function hasPortalAncestor(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === "portal") return true;
  }
  return false;
}

function text(node) {
  return typeof node === "string" ? node : (node.children?.map(text).join("") ?? "");
}

test("project actions menu renders outside the clipped project group", async (t) => {
  const { createNodeMock, restore } = installMenuDom();
  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    restore();
  });

  await act(async () => {
    renderer = create(
      createElement(ProjectSessionGroup, {
        projectRoot: "D:/work/UNIAPP-SMT",
        projectName: "UNIAPP-SMT",
        homeDir: "C:/Users/test",
        nodes: [],
        sessionCount: 1,
        runningCount: 0,
        unreadCount: 0,
        isActive: false,
        collapsed: false,
        selectedSessionId: null,
        runningSessionIds: new Set(),
        unreadSessionIds: new Set(),
        onToggleCollapse() {},
        onActivateProject() {},
        onNewSessionInProject() {},
        onRemoveProject() {},
        onSelectSession() {},
      }),
      { createNodeMock },
    );
  });

  const trigger = renderer.root.find(
    (node) => node.type === "button" && node.props["aria-label"]?.startsWith("Project actions for"),
  );
  await act(async () => trigger.props.onClick({ stopPropagation() {} }));

  const menu = renderer.root.find((node) => node.type === "div" && node.props.role === "menu");
  assert.equal(hasPortalAncestor(menu), true, "project menu must escape overflow-hidden sidebar ancestors");
  assert.equal(menu.props.style.position, "fixed");
});

test("project removal confirmation stays in the same portaled layer", async (t) => {
  const { createNodeMock, restore } = installMenuDom();
  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    restore();
  });

  await act(async () => {
    renderer = create(
      createElement(ProjectSessionGroup, {
        projectRoot: "D:/work/UNIAPP-SMT",
        projectName: "UNIAPP-SMT",
        homeDir: "C:/Users/test",
        nodes: [],
        sessionCount: 1,
        runningCount: 0,
        unreadCount: 0,
        isActive: false,
        collapsed: false,
        selectedSessionId: null,
        runningSessionIds: new Set(),
        unreadSessionIds: new Set(),
        onToggleCollapse() {},
        onActivateProject() {},
        onNewSessionInProject() {},
        onRemoveProject() {},
        onSelectSession() {},
      }),
      { createNodeMock },
    );
  });

  const trigger = renderer.root.find(
    (node) => node.type === "button" && node.props["aria-label"]?.startsWith("Project actions for"),
  );
  await act(async () => trigger.props.onClick({ stopPropagation() {} }));
  const remove = renderer.root.find(
    (node) => node.type === "button" && node.props.role === "menuitem" && text(node).includes("Remove project"),
  );
  await act(async () => remove.props.onClick({ stopPropagation() {} }));

  const dialog = renderer.root.find((node) => node.type === "div" && node.props.role === "alertdialog");
  assert.equal(hasPortalAncestor(dialog), true, "project removal confirmation must remain in the portaled layer");
  assert.equal(dialog.props.style.position, "fixed");
});

test("project group shows one presence dot per remote host", async (t) => {
  const { createNodeMock, restore } = installMenuDom();
  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    restore();
  });

  await act(async () => {
    renderer = create(
      createElement(ProjectSessionGroup, {
        projectRoot: "D:/work/UNIAPP-SMT",
        projectName: "UNIAPP-SMT",
        homeDir: "C:/Users/test",
        nodes: [],
        sessionCount: 1,
        runningCount: 0,
        unreadCount: 0,
        isActive: false,
        collapsed: false,
        selectedSessionId: null,
        runningSessionIds: new Set(),
        unreadSessionIds: new Set(),
        remoteHosts: [
          { hostId: "host-b", label: "PC-B", state: "online" },
          { hostId: "host-c", state: "syncing" },
        ],
        onToggleCollapse() {},
        onActivateProject() {},
        onNewSessionInProject() {},
        onRemoveProject() {},
        onSelectSession() {},
      }),
      { createNodeMock },
    );
  });

  const dots = renderer.root.findAll(
    (node) =>
      node.type === "span" &&
      node.props.role === "presentation" &&
      String(node.props.className ?? "").includes("pi-status-dot"),
  );
  assert.equal(dots.length, 2, "one presence dot per remote host");
  assert.equal(dots[0].props.title, "PC-B · Online");
  assert.equal(dots[1].props.title, "host-c · Syncing");
  assert.equal(dots[1].props["data-pulse"], "true", "syncing dots pulse");
});

test("project group shows a gentle badge for peer running sessions", async (t) => {
  const { createNodeMock, restore } = installMenuDom();
  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    restore();
  });

  await act(async () => {
    renderer = create(
      createElement(ProjectSessionGroup, {
        projectRoot: "D:/work/UNIAPP-SMT",
        projectName: "UNIAPP-SMT",
        homeDir: "C:/Users/test",
        nodes: [],
        sessionCount: 1,
        runningCount: 0,
        unreadCount: 0,
        isActive: false,
        collapsed: false,
        selectedSessionId: null,
        runningSessionIds: new Set(),
        unreadSessionIds: new Set(),
        peerRunning: { total: 2, hosts: [{ hostId: "host-b", running: 2 }] },
        onToggleCollapse() {},
        onActivateProject() {},
        onNewSessionInProject() {},
        onRemoveProject() {},
        onSelectSession() {},
      }),
      { createNodeMock },
    );
  });

  const badge = renderer.root.find(
    (node) => node.type === "span" && node.props.title === "2 running on paired computers",
  );
  assert.equal(text(badge).includes("2"), true);
  assert.equal(badge.props.style.color, "var(--warning)");
});

test("session actions menu renders outside the clipped session list", async (t) => {
  const { createNodeMock, restore } = installMenuDom();
  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    restore();
  });

  await act(async () => {
    renderer = create(
      createElement(SessionTreeItem, {
        node: {
          session: {
            id: "session-1",
            name: "Test session",
            cwd: "D:/work/UNIAPP-SMT",
            projectRoot: "D:/work/UNIAPP-SMT",
            path: "/session-1",
            created: "2026-12-01T00:00:00Z",
            modified: "2026-12-01T00:00:00Z",
            messageCount: 1,
            firstMessage: "Test session",
          },
          children: [],
        },
        selectedSessionId: null,
        runningSessionIds: new Set(),
        unreadSessionIds: new Set(),
        onSelectSession() {},
        depth: 0,
      }),
      { createNodeMock },
    );
  });

  const trigger = renderer.root.find(
    (node) => node.type === "button" && node.props["aria-label"]?.startsWith("Session actions for"),
  );
  await act(async () => trigger.props.onClick({ stopPropagation() {} }));

  const menu = renderer.root.find((node) => node.type === "div" && node.props.role === "menu");
  assert.equal(hasPortalAncestor(menu), true, "session menu must escape the scrollable sidebar clipping ancestors");
  assert.equal(menu.props.style.position, "fixed");
});

test("shared/remote project removal warns that all linked computers and sessions will be deleted", async (t) => {
  const { createNodeMock, restore } = installMenuDom();
  let renderer;
  t.after(async () => {
    if (renderer) await act(async () => renderer.unmount());
    restore();
  });

  let edited = 0;
  await act(async () => {
    renderer = create(
      createElement(ProjectSessionGroup, {
        projectRoot: "C:/server",
        projectName: "server",
        shared: true,
        remoteOnly: true,
        homeDir: "C:/Users/test",
        nodes: [],
        sessionCount: 2,
        runningCount: 0,
        unreadCount: 0,
        isActive: false,
        collapsed: false,
        selectedSessionId: null,
        runningSessionIds: new Set(),
        unreadSessionIds: new Set(),
        onToggleCollapse() {},
        onActivateProject() {},
        onNewSessionInProject() {},
        onEditProject() {
          edited += 1;
        },
        onRemoveProject() {},
        onSelectSession() {},
      }),
      { createNodeMock },
    );
  });

  const trigger = renderer.root.find(
    (node) => node.type === "button" && node.props["aria-label"]?.startsWith("Project actions for"),
  );
  await act(async () => trigger.props.onClick({ stopPropagation() {} }));
  const explorerItems = renderer.root.findAll(
    (node) => node.type === "button" && node.props.role === "menuitem" && text(node).includes("Show in File Explorer"),
  );
  assert.equal(explorerItems.length, 0, "remote-only projects should not offer local Show in File Explorer");
  const editItem = renderer.root.find(
    (node) => node.type === "button" && node.props.role === "menuitem" && text(node).includes("Edit project"),
  );
  await act(async () => editItem.props.onClick({ stopPropagation() {} }));
  assert.equal(edited, 1);

  await act(async () => trigger.props.onClick({ stopPropagation() {} }));
  const remove = renderer.root.find(
    (node) => node.type === "button" && node.props.role === "menuitem" && text(node).includes("Remove project"),
  );
  await act(async () => remove.props.onClick({ stopPropagation() {} }));

  const dialog = renderer.root.find((node) => node.type === "div" && node.props.role === "alertdialog");
  const body = text(dialog);
  assert.match(body, /this computer and all linked computers/i);
  assert.match(body, /project files on disk are untouched/i);
});
