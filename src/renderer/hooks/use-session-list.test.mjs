import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { createElement, Fragment, useSyncExternalStore } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { RpcError } from "../../contract/types.ts";
import { createDeferred } from "#test-timing";

const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
after(() => {
  if (previousActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  else globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
});

const { useSessionList, useSidebarWorkspace, SessionSidebar, WorktreePicker, testApi } = await importTestBundle(
  "session-list-hook",
  {
    packages: "external",
    stdin: {
      contents:
        'export {useSessionList} from "./useSessionList.ts"; export {useSidebarWorkspace} from "./useSidebarWorkspace.ts"; export {SessionSidebar} from "../components/SessionSidebar.tsx"; export {WorktreePicker} from "../components/sidebar/WorktreePicker.tsx"; export * as testApi from "@/lib/api-client";',
      resolveDir: import.meta.dirname,
      loader: "ts",
    },
    tsconfig: path.join(import.meta.dirname, "../../../tsconfig.renderer.json"),
    external: ["react", "react-dom", "react-dom/*"],
    plugins: [
      {
        name: "session-list-fixture",
        setup(build) {
          build.onResolve({ filter: /^@\/(i18n|lib\/api-client)$/ }, ({ path }) => ({ path, namespace: "list-test" }));
          build.onLoad({ filter: /.*/, namespace: "list-test" }, ({ path }) => ({
            loader: "js",
            contents:
              path === "@/i18n"
                ? `
        const t = (_key, fallback) => fallback;
        export function useI18n() { return {t, language: 'en'}; }
      `
                : `
        export const subscriptions = [], running = [], lists = [], requests = [];
        let installation, runningInstallation, worktrees;
        export function reset(next, runningNext, worktreeResponse) { worktrees = worktreeResponse;subscriptions.length = running.length = lists.length = requests.length = 0; installation = next; runningInstallation = runningNext;}
        function pending(list, method, params) {let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});list.push({method,params,resolve,reject});return promise;}
        export function listSessions() {return pending(lists, 'sessions.list');}
        export function listModels() {return Promise.resolve({models:[],defaultModel:null,nameMap:{},imageInputs:{},thinkingLevels:{},thinkingLevelMaps:{},catalog:{source:'cache',refreshed:false,aborted:false,warnings:[]}});}
        export function listScheduledTasks() {return Promise.resolve({tasks:[]});}
        export function upsertScheduledTask() {return Promise.resolve({tasks:[]});}
        export function deleteScheduledTask() {return Promise.resolve({tasks:[]});}
        export function setScheduledTaskEnabled() {return Promise.resolve({tasks:[]});}
        export function runScheduledTaskNow() {return Promise.resolve({result:{taskId:'',outcome:'ok',startedAt:0,finishedAt:0}});}
        export function subscribeScheduledTasksChanged() {return Promise.resolve(()=>{});}
        export async function subscribeRunning(on) {const entry={on,closed:0};running.push(entry);if(runningInstallation) await runningInstallation;return()=>entry.closed++;}
        export async function subscribeSessionsChanged(on) {
          const entry = {on, closed: 0}; subscriptions.push(entry);
          if(installation) await installation;
          return () => entry.closed++;
        }
        export async function call(method, params) {
          if(method === 'system.home') return {home:'/fixture'};
          if(method === 'worktrees.list' && worktrees) return worktrees(params.projectRoot);
          if(method === 'worktrees.list') return {projectRoot: params.projectRoot, isGit: false, isTopLevel: true, worktrees: []};
          return pending(requests,method,params);
        }
      `,
          }));
        },
      },
      {
        name: "session-list-portal-stub",
        setup(build) {
          // Inline portal children (the shared Dialog shell) so the fixture's
          // minimal document stub never needs a real container.
          build.onResolve({ filter: /^react-dom$/ }, () => ({ path: "react-dom-stub", namespace: "list-portal" }));
          build.onLoad({ filter: /.*/, namespace: "list-portal" }, () => ({
            contents: "export const createPortal = (children) => children;",
          }));
        },
      },
      {
        name: "session-list-peer-stub",
        setup(build) {
          // Peer presence/activity, mirror sessions and the viewer's MarkdownBody
          // are unrelated to session-list behavior; virtualize them to keep the
          // bundle light.
          build.onResolve(
            {
              filter:
                /^@\/(components\/MarkdownBody|hooks\/usePeerPresence|hooks\/usePeerActivity|hooks\/useMirrorSessions)$/,
            },
            ({ path }) => ({ path, namespace: "list-peer" }),
          );
          build.onLoad({ filter: /.*/, namespace: "list-peer" }, ({ path }) => ({
            loader: "js",
            contents:
              path === "@/components/MarkdownBody"
                ? 'import {createElement} from "react"; export const MarkdownBody = ({children}) => createElement("div", null, children);'
                : path === "@/hooks/usePeerPresence"
                  ? "export function usePeerPresence() { return new Map(); }"
                  : path === "@/hooks/useMirrorSessions"
                    ? "export function useMirrorSessions() { return { sessions: [], refresh: () => {} }; }"
                    : "export function usePeerActivity() { return new Map(); }",
          }));
        },
      },
    ],
  },
);

const session = (id, name = id) => ({
  id,
  name,
  cwd: "/project",
  projectRoot: "/project",
  path: `/${id}`,
  created: "2026-09-26T00:00:00Z",
  modified: "2026-09-26T00:00:00Z",
  messageCount: 1,
  firstMessage: name,
});
const response = (sessions, runningSessionIds = []) => ({ sessions, runningSessionIds });
const textOf = (node) => (typeof node === "string" ? node : (node.children?.map(textOf).join("") ?? ""));

async function mount(
  t,
  { sidebar = false, toolbar = false, installation, runningInstallation, storedUnread = [], worktrees } = {},
) {
  testApi.reset(installation, runningInstallation, worktrees);
  const previous = new Map(
    ["window", "document", "EventSource"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const storage = new Map(storedUnread.length ? [["pi-desktop:unread-session-ids", JSON.stringify(storedUnread)]] : []);
  const sources = testApi.running,
    requests = testApi.lists,
    mutations = testApi.requests;
  const alerts = [],
    selectedDirectories = [],
    selectedProjects = [],
    directoryChoices = [];
  globalThis.window = {
    innerHeight: 800,
    innerWidth: 1200,
    visualViewport: null,
    addEventListener() {},
    removeEventListener() {},
    alert: (message) => alerts.push(message),
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    cancelAnimationFrame: (timer) => clearTimeout(timer),
    piBridge: {
      async selectDirectory() {
        return directoryChoices.shift() ?? null;
      },
      async selectDirectories() {
        const path = directoryChoices.shift();
        return path ? [path] : null;
      },
    },
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  };
  globalThis.document = { addEventListener() {}, removeEventListener() {}, body: { style: {} } };
  globalThis.EventSource = class {
    constructor() {
      throw new Error("Sidebar must use typed streams");
    }
  };
  t.mock.method(globalThis, "fetch", () => {
    throw new Error("Sidebar must use typed RPC");
  });
  let current, renderer;
  const deleted = [];
  const onSessionDeleted = (id) => deleted.push(id);
  const onSelectSession = () => {};
  const onCwdChange = (cwd, projectRoot) => {
    selectedDirectories.push(cwd);
    selectedProjects.push(projectRoot);
  };
  function WorktreeToolbar({ sessionList }) {
    const snapshot = useSyncExternalStore(sessionList.subscribe, sessionList.getSnapshot, sessionList.getSnapshot);
    const workspace = useSidebarWorkspace({
      allSessions: snapshot.sessions,
      selectedCwd: "/project",
      onCwdChange,
      projectInfoRevision: snapshot.projectInfoRevision,
    });
    return createElement(WorktreePicker, {
      compact: true,
      selectedCwd: workspace.selectedCwd,
      selectedProject: workspace.selectedProject,
      homeDir: workspace.homeDir,
      worktreeState: workspace.worktreeState,
      worktreeLoadingCwd: workspace.worktreeLoadingCwd,
      setSelectedCwd: workspace.setSelectedCwd,
      onCreated: workspace.registerCreatedWorktree,
      onRefresh: workspace.refreshWorktrees,
    });
  }
  function Probe() {
    current = useSessionList();
    return createElement(
      Fragment,
      null,
      sidebar
        ? createElement(SessionSidebar, {
            sessionList: current,
            selectedSessionId: null,
            selectedCwd: "/project",
            onSelectSession,
            onSessionDeleted,
            onCwdChange,
            projects: [],
            projectsReady: true,
            projectError: null,
            onRetryProjects: () => {},
            selectedProjectId: null,
            onSelectProject: () => {},
            onCreateProject: () => Promise.reject(new Error("not used")),
          })
        : null,
      toolbar ? createElement(WorktreeToolbar, { sessionList: current }) : null,
    );
  }
  const unmount = async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
  };
  t.after(async () => {
    await unmount();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  await act(async () => {
    renderer = create(createElement(Probe), {
      createNodeMock: () => ({
        getBoundingClientRect: () => ({ top: 100, left: 300, width: 22, height: 22, bottom: 122, right: 322 }),
        focus() {},
        select() {},
        contains: () => false,
      }),
    });
  });
  return {
    get current() {
      return current;
    },
    get renderer() {
      return renderer;
    },
    requests,
    sources,
    deleted,
    storage,
    alerts,
    selectedDirectories,
    selectedProjects,
    directoryChoices,
    mutations,
    unmount,
    async reply(index, value) {
      await act(async () => requests[index].resolve(value));
    },
    async fail(index, code, message) {
      await act(async () => requests[index].reject(new RpcError({ code, message })));
    },
    next(method) {
      const req = mutations.find((req) => req.method === method && !req.settled);
      assert.ok(req, "Missing " + method);
      return req;
    },
    async replyRpc(method, data) {
      const req = this.next(method);
      req.settled = true;
      await act(async () => req.resolve(data));
    },
    async failRpc(method, code, message, detail) {
      const req = this.next(method);
      req.settled = true;
      await act(async () => req.reject(new RpcError({ code, message, detail })));
    },
    async click(label) {
      const text = (node) => (typeof node === "string" ? node : (node.children?.map(text).join("") ?? ""));
      const node = renderer.root.find(
        (node) =>
          typeof node.type === "string" &&
          typeof node.props.onClick === "function" &&
          (node.props["aria-label"] === label || node.props.title === label || text(node) === label),
      );
      await act(async () => {
        void node.props.onClick({ stopPropagation() {}, preventDefault() {} });
      });
    },
    async change(event) {
      await act(async () => testApi.subscriptions[0].on(event));
    },
  };
}

test("one mounted catalog serves sidebar updates and metadata without duplicating list requests", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  assert.equal(fixture.requests.length, 1);
  assert.equal(testApi.subscriptions.length, 1);
  await fixture.reply(0, response([session("one")]));
  await fixture.change({ cwd: "/project", session: session("one", "Renamed") });
  assert.deepEqual(await fixture.current.findSession("one"), session("one", "Renamed"));
  assert.equal(
    fixture.renderer.root.findAll(
      (node) => typeof node.type === "string" && node.props["aria-label"] === "Session actions for Renamed",
    ).length,
    1,
  );
  assert.equal(fixture.requests.length, 1);
  await fixture.change({ cwd: "/project", sessionId: "one", deleted: true });
  await fixture.change({ cwd: "/project", sessionId: "one", deleted: true });
  assert.deepEqual(fixture.deleted, ["one"]);
  assert.equal(
    fixture.renderer.root.findAll(
      (node) => typeof node.type === "string" && node.props["aria-label"] === "Session actions for Renamed",
    ).length,
    0,
  );
  await fixture.unmount();
  assert.equal(testApi.subscriptions[0].closed, 1);
  assert.equal(fixture.sources[0].closed, 1);
});

test("live running status keeps precedence over a late list fallback", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  await act(async () => fixture.sources[0].on({ type: "running", sessionIds: ["one"] }));
  await fixture.reply(0, response([session("one")], []));
  assert.equal(fixture.renderer.root.findAll((node) => node.props["aria-label"] === "Agent running").length, 1);
  await act(async () => fixture.sources[0].on({ type: "running", sessionIds: [] }));
  assert.equal(fixture.renderer.root.findAll((node) => node.props["aria-label"] === "Agent running").length, 0);
  assert.equal(fixture.requests.length, 1);
});

test("failed initial loading preserves unread markers and manual retry restores the list", async (t) => {
  const fixture = await mount(t, { sidebar: true, storedUnread: ["one"] });
  await fixture.fail(0, "FORBIDDEN", "Fixture access denied");
  assert.deepEqual(JSON.parse(fixture.storage.get("pi-desktop:unread-session-ids")), ["one"]);
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Fixture access denied/);
  const refresh = fixture.renderer.root.find((node) => node.type === "button" && node.props.title === "Refresh");
  await act(async () => {
    void refresh.props.onClick();
  });
  assert.equal(fixture.requests.length, 2);
  await fixture.reply(1, response([session("one")]));
  assert.equal(fixture.current.getSnapshot().error, null);
  assert.equal(fixture.current.getSnapshot().loading, false);
});

test("subscription failure still loads sessions and keeps committed-operation fallback available", async (t) => {
  const installation = createDeferred();
  const fixture = await mount(t, { installation: installation.promise });
  assert.equal(fixture.requests.length, 0);
  await act(async () => installation.reject(new Error("Unavailable stream")));
  assert.equal(fixture.requests.length, 1);
  await fixture.reply(0, response([session("one")]));
  assert.equal(fixture.current.getSnapshot().live, false);
  await act(async () => fixture.current.refreshIfDisconnected());
  assert.equal(fixture.requests.length, 2);
  await fixture.reply(1, response([session("one", "Updated")]));
});

test("unmount releases a subscription installed late and prevents it from starting a list read", async (t) => {
  const installation = createDeferred();
  const fixture = await mount(t, { installation: installation.promise });
  const snapshot = fixture.current.getSnapshot();
  await fixture.unmount();
  await act(async () => installation.resolve());
  assert.equal(testApi.subscriptions[0].closed, 1);
  testApi.subscriptions[0].on({ cwd: "/project", session: session("late") });
  assert.equal(fixture.current.getSnapshot(), snapshot);
  assert.equal(fixture.requests.length, 0);
});

test("running subscriptions installed after unmount are released once", async (t) => {
  const pending = createDeferred();
  const fixture = await mount(t, { sidebar: true, runningInstallation: pending.promise });
  await fixture.reply(0, response([session("one")]));
  await fixture.unmount();
  await act(async () => pending.resolve());
  assert.equal(fixture.sources[0].closed, 1);
  await act(async () => fixture.sources[0].on({ type: "running", sessionIds: ["late"] }));
  assert.equal(fixture.requests.length, 1);
});

test("custom and native directory choices use canonical RPC results and preserve validation failures", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  await fixture.reply(0, response([session("one")]));
  await fixture.click("/project");
  await fixture.click("Custom path…");
  const input = () =>
    fixture.renderer.root.find((node) => node.type === "input" && node.props.placeholder === "/path/to/project");
  await act(async () => input().props.onChange({ target: { value: "  /typed path  " } }));
  await act(async () => input().props.onKeyDown({ key: "Enter", preventDefault() {} }));
  assert.deepEqual(fixture.next("system.validateCwd").params, { path: "/typed path" });
  const previous = [...fixture.selectedDirectories];
  await fixture.replyRpc("system.validateCwd", { ok: false, reason: "not-directory", error: "Not a directory" });
  assert.deepEqual(fixture.selectedDirectories, previous);
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Not a directory/);
  await act(async () => input().props.onKeyDown({ key: "Enter", preventDefault() {} }));
  await fixture.replyRpc("system.validateCwd", { ok: true, path: "/canonical" });
  // A canonical path that matches no registered project opens the create dialog
  // instead of silently switching directories; the invalid entry never changes cwd.
  assert.deepEqual(fixture.selectedDirectories, previous);
  fixture.directoryChoices.push("/chosen with spaces");
  // Aggregated mode renders one "Create project" entry in the picker and one in
  // the sidebar header area; click the first match.
  const createButtons = fixture.renderer.root.findAll(
    (node) =>
      typeof node.type === "string" &&
      typeof node.props.onClick === "function" &&
      (node.props["aria-label"] === "Create project" ||
        node.props.title === "Create project" ||
        textOf(node) === "Create project"),
  );
  assert.ok(createButtons.length >= 1, "no Create project button found");
  await act(async () => {
    void createButtons[0].props.onClick({ stopPropagation() {}, preventDefault() {} });
  });
  // The create dialog mounts; "Add folders" uses the multi-select bridge, never
  // the single-directory picker. findAll can also match an ancestor whose text
  // contains the label, so require a real button element.
  const addFolders = fixture.renderer.root.findAll(
    (node) =>
      node.type === "button" && typeof node.props.onClick === "function" && textOf(node).includes("Add folders"),
  );
  assert.ok(addFolders.length >= 1, "create dialog did not open");
  await act(async () => {
    void addFolders[0].props.onClick({ stopPropagation() {}, preventDefault() {} });
  });
  assert.deepEqual(
    fixture.directoryChoices,
    [],
    "the create dialog uses selectDirectories, never the single-directory picker",
  );
});

test("rename commits typed id/name and relies on the index event without another list request", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  await fixture.reply(0, response([session("one")]));
  await fixture.click("Session actions for one");
  await fixture.click("Rename");
  const editor = () => fixture.renderer.root.find((node) => node.type === "input" && node.props.value === "one");
  await act(async () => editor().props.onChange({ target: { value: "  Renamed  " } }));
  const renamedInput = fixture.renderer.root.find(
    (node) => node.type === "input" && node.props.value === "  Renamed  ",
  );
  await act(async () => renamedInput.props.onKeyDown({ key: "Enter" }));
  assert.deepEqual(fixture.next("sessions.rename").params, { id: "one", name: "Renamed" });
  await fixture.change({ cwd: "/project", session: session("one", "Renamed") });
  await fixture.replyRpc("sessions.rename", { ok: true });
  assert.equal(fixture.requests.length, 1);
  assert.ok(fixture.renderer.root.find((node) => node.props["aria-label"] === "Session actions for Renamed"));
});

test("session tree expansion survives index updates and row menus close with Escape", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  const child = { ...session("child", "Child"), parentSessionId: "parent" };
  await fixture.reply(0, response([session("parent", "Parent"), child]));
  const button = (label) =>
    fixture.renderer.root.find((node) => node.type === "button" && node.props["aria-label"] === label);
  assert.ok(button("Session actions for Child"));
  await fixture.click("Collapse forks");
  await fixture.change({ cwd: "/project", session: { ...child, name: "Updated child" } });
  assert.equal(
    fixture.renderer.root.findAll((node) => node.props["aria-label"] === "Session actions for Updated child").length,
    0,
  );
  await fixture.click("Expand forks");
  assert.ok(button("Session actions for Updated child"));
  await fixture.click("Session actions for Updated child");
  assert.equal(button("Session actions for Updated child").props["aria-expanded"], true);
  // The Escape handler lives on the portaled menu itself.
  const menu = fixture.renderer.root.find((node) => node.type === "div" && node.props.role === "menu");
  let prevented = false;
  await act(async () =>
    menu.props.onKeyDown({
      key: "Escape",
      preventDefault() {
        prevented = true;
      },
    }),
  );
  assert.equal(prevented, true);
  assert.equal(button("Session actions for Updated child").props["aria-expanded"], false);
  assert.equal(fixture.renderer.root.findAll((node) => node.props.role === "menu").length, 0);
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.mutations.length, 0);
});

test("delete retains running guards and backend conflicts without issuing an implicit force", async (t) => {
  const fixture = await mount(t, { sidebar: true });
  await fixture.reply(0, response([session("one")]));
  await act(async () => fixture.sources[0].on({ type: "running", sessionIds: ["one"] }));
  await fixture.click("Session actions for one");
  await fixture.click("Delete");
  // The running guard surfaces as a ConfirmDialog alert.
  assert.match(textOf(fixture.renderer.root.find((node) => node.props.role === "dialog")), /still running/);
  await fixture.click("OK");
  assert.equal(fixture.renderer.root.findAll((node) => node.props.role === "dialog").length, 0);
  assert.equal(fixture.mutations.length, 0);
  await act(async () => fixture.sources[0].on({ type: "running", sessionIds: [] }));
  await fixture.click("Session actions for one");
  await fixture.click("Delete");
  await fixture.click("Delete");
  assert.deepEqual(fixture.next("sessions.delete").params, { id: "one" });
  await fixture.failRpc("sessions.delete", "CONFLICT", "Stop managed processes before deleting.");
  assert.deepEqual(fixture.deleted, []);
  assert.match(textOf(fixture.renderer.root.find((node) => node.props.role === "dialog")), /Stop managed processes/);
  await fixture.click("OK");
  await fixture.click("Session actions for one");
  await fixture.click("Delete");
  await fixture.click("Delete");
  await fixture.replyRpc("sessions.delete", { ok: true });
  await fixture.change({ cwd: "/project", sessionId: "one", deleted: true });
  assert.deepEqual(fixture.deleted, ["one"]);
});

test("worktree creation keeps project identity and dirty removal requires the explicit force action", async (t) => {
  let entries = [{ path: "/project", branch: "main", isMain: true }];
  const fixture = await mount(t, {
    sidebar: true,
    toolbar: true,
    worktrees: () => ({ projectRoot: "/project", isGit: true, isTopLevel: true, worktrees: entries }),
  });
  await fixture.reply(0, response([session("one")]));
  await fixture.click("Switch worktree: /project");
  await fixture.click("New worktree…");
  const input = fixture.renderer.root.find((node) => node.type === "input" && node.props.placeholder === "branch name");
  await act(async () => input.props.onChange({ target: { value: "feature" } }));
  await fixture.click("Create");
  assert.deepEqual(fixture.next("worktrees.create").params, {
    projectRoot: "/project",
    cwd: "/project",
    branch: "feature",
  });
  entries = [...entries, { path: "/project-feature", branch: "feature", isMain: false }];
  await fixture.replyRpc("worktrees.create", { worktree: entries[1] });
  assert.equal(fixture.selectedDirectories.at(-1), "/project-feature");
  assert.equal(fixture.selectedProjects.at(-1), "/project");
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Session actions for one/);
  await fixture.click("Switch worktree: /project-feature");
  await fixture.click("Remove worktree checkout /project-feature; the branch is kept");
  assert.deepEqual(fixture.next("worktrees.remove").params, {
    cwd: "/project",
    path: "/project-feature",
    force: false,
  });
  await fixture.failRpc("worktrees.remove", "CONFLICT", "Dirty checkout", { dirty: true });
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Uncommitted changes. Force remove checkout/);
  assert.equal(fixture.mutations.filter((request) => request.method === "worktrees.remove").length, 1);
  await fixture.click("Force");
  assert.equal(fixture.next("worktrees.remove").params.force, true);
  entries = entries.slice(0, 1);
  await fixture.replyRpc("worktrees.remove", { ok: true });
  assert.equal(fixture.selectedDirectories.at(-1), "/project");
  assert.equal(fixture.selectedProjects.at(-1), "/project");
});

test("toolchain project invalidation refreshes worktrees and session grouping without another directory selection", async (t) => {
  let ready = false;
  const reads = [];
  const fixture = await mount(t, {
    sidebar: true,
    toolbar: true,
    worktrees: (cwd) => {
      reads.push(cwd);
      return {
        projectRoot: ready ? "/canonical/project" : "/project",
        isGit: ready,
        isTopLevel: ready,
        worktrees: ready ? [{ path: "/project", branch: "main", isMain: true }] : [],
      };
    },
  });
  await fixture.reply(0, response([session("one")]));
  // Sidebar and toolbar each own a workspace reader, as in AppShell.
  assert.equal(reads.length, 2);
  const selections = [...fixture.selectedDirectories];
  ready = true;
  await fixture.change({ cwd: null, projectInfoChanged: true });
  await fixture.reply(1, response([{ ...session("one"), projectRoot: "/canonical/project" }]));
  assert.equal(reads.length, 4);
  assert.equal(fixture.selectedDirectories.at(-1), "/project");
  assert.deepEqual(fixture.selectedDirectories, selections, "metadata refresh must not navigate or remount chat");
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Switch worktree: \/project/);
  assert.match(JSON.stringify(fixture.renderer.toJSON()), /Session actions for one/);
  await fixture.change({
    cwd: "/project",
    session: { ...session("one", "renamed"), projectRoot: "/canonical/project" },
  });
  assert.equal(reads.length, 4, "ordinary message and title changes do not refetch worktrees");
});
