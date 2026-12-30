import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { act, create } from "react-test-renderer";
import { importTestBundle } from "#test-bundle";
import { installDomTestEnvironment, inlinePortalPlugin } from "../ui/dom-test-env.mjs";

const { CreateProjectDialog, setTestLanguage } = await importTestBundle("create-project-dialog", {
  packages: "external",
  stdin: {
    contents: 'export { CreateProjectDialog } from "./CreateProjectDialog"; export { setTestLanguage } from "@/i18n";',
    resolveDir: import.meta.dirname,
    loader: "tsx",
  },
  external: ["react", "react-test-renderer", "react/jsx-runtime"],
  plugins: [
    inlinePortalPlugin,
    {
      name: "create-project-i18n",
      setup(build) {
        build.onResolve({ filter: /^@\/i18n$/ }, () => ({ path: "i18n", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `let language = "en";
            const translations = {
              zh: {
                projectRootInvalid: "该文件夹不可用或无法读取。",
                projectCreateFailed: "无法创建项目，请重试。",
              },
            };
            export const setTestLanguage = (next) => { language = next; };
            export const useI18n = () => ({
              t: (key, fallback) => translations[language]?.[key] ?? fallback,
            });`,
        }));
      },
    },
  ],
  alias: { "@": path.resolve(import.meta.dirname, "../..") },
  loader: { ".css": "empty" },
  jsx: "automatic",
});

function text(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return node?.children?.map(text).join("") ?? "";
}

async function mount(t, overrides = {}, rendererOptions = {}) {
  const { restore, documentListeners } = installDomTestEnvironment();
  const requests = [];
  let closes = 0;
  const selections = [];
  const props = {
    open: true,
    onClose: () => {
      closes += 1;
    },
    onCreate: async (request) => {
      requests.push(request);
    },
    selectDirectories: async () => selections.shift() ?? null,
    validateRoots: async (paths) => paths.map((value) => ({ path: value, canonicalPath: value })),
    loadRemoteRoots: async () => [{ path: "D:\\work\\service", label: "service" }],
    ...overrides,
  };
  let renderer;
  await act(async () => {
    renderer = create(createElement(CreateProjectDialog, props), {
      createNodeMock:
        rendererOptions.createNodeMock ??
        ((element) =>
          element.type === "button"
            ? {
                getBoundingClientRect: () => ({ top: 10, left: 10, width: 200, height: 32, bottom: 42, right: 210 }),
                closest: () => null,
                focus() {},
              }
            : null),
      ...rendererOptions,
    });
  });
  t.after(async () => {
    await act(async () => renderer.unmount());
    restore();
  });
  const buttons = () => renderer.root.findAllByType("button");
  const button = (label) => buttons().find((node) => text(node) === label || node.props["aria-label"] === label);
  return {
    renderer,
    props,
    requests,
    selections,
    documentListeners,
    get closes() {
      return closes;
    },
    button,
    inputs: () => renderer.root.findAllByType("input"),
    /** The project-name field: always the first input, remote path comes later. */
    input: () => renderer.root.findAllByType("input")[0],
    async click(label) {
      const target = button(label);
      assert.ok(target, `Missing button: ${label}`);
      assert.notEqual(target.props.disabled, true, `Disabled button: ${label}`);
      await act(async () => {
        await target.props.onClick();
      });
    },
    async rename(value) {
      await act(async () => renderer.root.findAllByType("input")[0].props.onChange({ target: { value } }));
    },
    async settle() {
      await act(async () => {});
    },
    async choose(label, optionText) {
      const trigger = renderer.root.findAllByType("button").find((node) => node.props["aria-label"] === label);
      assert.ok(trigger, `Missing select: ${label}`);
      await act(async () => trigger.props.onClick());
      const option = renderer.root.findAllByProps({ role: "option" }).find((node) => text(node).includes(optionText));
      assert.ok(option, `Missing option: ${optionText}`);
      await act(async () => option.props.onClick());
    },
    async update(changes) {
      Object.assign(props, changes);
      await act(async () => renderer.update(createElement(CreateProjectDialog, props)));
    },
  };
}

test("appends batches, deduplicates canonical paths, and preserves a manually edited name", async (t) => {
  const fixture = await mount(t, {
    validateRoots: async (paths) =>
      paths.map((value) => ({
        path: value,
        canonicalPath: value === "/alias/frontend" ? "/code/frontend" : value,
      })),
  });
  fixture.selections.push(["/code/frontend", "/code/backend"]);
  await fixture.click("Add folders");
  assert.equal(fixture.input().props.value, "frontend");
  await fixture.rename("Storefront");
  fixture.selections.push(["/alias/frontend", "/code/shared"]);
  await fixture.click("Add folders");
  assert.equal(fixture.input().props.value, "Storefront");
  assert.match(text(fixture.renderer.toJSON()), /1 duplicate folder\(s\) were skipped/);
  await fixture.click("Create project");
  assert.equal(fixture.requests.length, 1);
  const request = fixture.requests[0];
  assert.equal(request.name, "Storefront");
  assert.deepEqual(
    request.roots.map((root) => root.path),
    ["/code/frontend", "/code/backend", "/code/shared"],
  );
  assert.equal(request.primaryRootId, request.roots[0].id);
  assert.equal(new Set(request.roots.map((root) => root.id)).size, 3);
  assert.ok(request.requestId);
  assert.equal(fixture.closes, 1);
});

test("opens with focus in the project name field", async (t) => {
  const focused = [];
  await mount(
    t,
    {},
    {
      createNodeMock(element) {
        if (element.type === "input") return { focus: () => focused.push("name") };
        if (element.props.role === "dialog") return { focus: () => focused.push("dialog"), querySelectorAll: () => [] };
        return null;
      },
    },
  );
  assert.equal(focused.at(-1), "name");
});

async function makePrimary(fixture, path) {
  const row = fixture.renderer.root.findAllByType("li").find((node) => text(node).includes(path));
  assert.ok(row, `Missing folder row: ${path}`);
  const button = row.findAllByType("button").find((node) => text(node) === "Make primary");
  await act(async () => button.props.onClick());
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("switches the primary folder, follows its automatic name, and promotes the first remaining folder", async (t) => {
  const fixture = await mount(t);
  fixture.selections.push(["C:\\code\\frontend", "C:\\code\\backend", "C:\\code\\shared"]);
  await fixture.click("Add folders");
  await makePrimary(fixture, "C:\\code\\backend");
  assert.equal(fixture.input().props.value, "backend");
  await fixture.click("Remove folder: C:\\code\\backend");
  assert.equal(fixture.input().props.value, "frontend");
  await fixture.rename("My project");
  await makePrimary(fixture, "C:\\code\\shared");
  assert.equal(fixture.input().props.value, "My project");
  await fixture.click("Create project");
  assert.equal(fixture.requests[0].primaryRootId, fixture.requests[0].roots[1].id);
});

test("shows validation errors on folder rows and requires removal of an invalid folder", async (t) => {
  const fixture = await mount(t, {
    validateRoots: async (paths) =>
      paths.map((value) =>
        value === "/missing" ? { path: value, error: "Folder does not exist" } : { path: value, canonicalPath: value },
      ),
  });
  fixture.selections.push(["/code/frontend", "/missing"]);
  await fixture.click("Add folders");
  const invalid = fixture.renderer.root.findAllByType("li").find((node) => text(node).includes("/missing"));
  assert.match(text(invalid), /This folder is unavailable or cannot be read\./);
  assert.equal(fixture.button("Create project").props.disabled, true);
  await fixture.click("Remove folder: /missing");
  assert.equal(fixture.button("Create project").props.disabled, false);
  await fixture.click("Remove folder: /code/frontend");
  assert.equal(fixture.input().props.value, "");
  assert.equal(fixture.button("Create project").props.disabled, true);
});

test("cancelling the native picker preserves the draft and does not validate empty selections", async (t) => {
  const validations = [];
  const fixture = await mount(t, {
    validateRoots: async (paths) => {
      validations.push(paths);
      return paths.map((value) => ({ path: value, canonicalPath: value }));
    },
  });
  fixture.selections.push(["/code/frontend"], null, []);
  await fixture.click("Add folders");
  await fixture.rename("Custom name");
  await fixture.click("Add folders");
  await fixture.click("Add folders");
  assert.equal(fixture.input().props.value, "Custom name");
  assert.equal(fixture.renderer.root.findAllByType("li").length, 1);
  assert.deepEqual(validations, [["/code/frontend"]]);
  assert.equal(fixture.closes, 0);
});

test("folder validation failures use the selected language instead of host error text", async (t) => {
  setTestLanguage("zh");
  t.after(() => setTestLanguage("en"));
  const fixture = await mount(t, {
    validateRoots: async (paths) => paths.map((value) => ({ path: value, error: "Directory does not exist" })),
  });
  fixture.selections.push(["/missing"]);
  await fixture.click("Add folders");
  const content = text(fixture.renderer.toJSON());
  assert.match(content, /该文件夹不可用或无法读取/);
  assert.doesNotMatch(content, /Directory does not exist/);
  assert.equal(fixture.button("Create project").props.disabled, true);
});

test("project creation failures use the selected language and retain the draft", async (t) => {
  setTestLanguage("zh");
  t.after(() => setTestLanguage("en"));
  const fixture = await mount(t, {
    onCreate: async () => {
      throw new Error("Connection interrupted");
    },
  });
  fixture.selections.push(["/code/frontend"]);
  await fixture.click("Add folders");
  await fixture.click("Create project");
  const content = text(fixture.renderer.toJSON());
  assert.match(content, /无法创建项目，请重试/);
  assert.doesNotMatch(content, /Connection interrupted/);
  assert.equal(fixture.closes, 0);
  assert.equal(fixture.input().props.value, "frontend");
});

test("reuses requestId after failure and picker cancellation, and locks dismissal while creating", async (t) => {
  const attempts = [];
  const saving = deferred();
  const fixture = await mount(t, {
    onCreate: async (request) => {
      attempts.push(request);
      if (attempts.length === 1) throw new Error("Connection interrupted");
      await saving.promise;
    },
  });
  fixture.selections.push(["/code/frontend"]);
  await fixture.click("Add folders");
  await fixture.click("Create project");
  assert.match(text(fixture.renderer.toJSON()), /Could not create the project\. Please try again\./);
  assert.doesNotMatch(text(fixture.renderer.toJSON()), /Connection interrupted/);
  assert.equal(fixture.closes, 0);
  await fixture.click("Add folders");
  const submitAgain = fixture.button("Create project").props.onClick;
  const closeAgain = fixture.button("Cancel").props.onClick;
  let pending;
  await act(async () => {
    pending = submitAgain();
  });
  assert.equal(fixture.button("Creating…").props.disabled, true);
  assert.equal(fixture.button("Cancel").props.disabled, true);
  assert.equal(fixture.button("Close").props.disabled, true);
  assert.equal(fixture.button("Add folders").props.disabled, true);
  assert.equal(fixture.input().props.disabled, true);
  await act(async () => {
    await submitAgain();
    closeAgain();
    fixture.documentListeners.get("keydown")?.forEach((listener) => listener({ key: "Escape" }));
  });
  assert.equal(fixture.closes, 0);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  await act(async () => {
    saving.resolve();
    await pending;
  });
  assert.equal(fixture.closes, 1);
});

test("editing a failed draft changes its requestId while preserving stable root ids", async (t) => {
  const attempts = [];
  const fixture = await mount(t, {
    onCreate: async (request) => {
      attempts.push(request);
      throw new Error("Try again");
    },
  });
  fixture.selections.push(["/code/frontend"]);
  await fixture.click("Add folders");
  await fixture.click("Create project");
  await fixture.rename("Renamed");
  await fixture.click("Create project");
  assert.notEqual(attempts[0].requestId, attempts[1].requestId);
  assert.deepEqual(attempts[0].roots, attempts[1].roots);
  assert.equal(attempts[1].name, "Renamed");
});

test("rejects blank, overlong and control-character names and trims the submitted name", async (t) => {
  const fixture = await mount(t);
  assert.equal(fixture.button("Create project").props.disabled, true);
  fixture.selections.push(["/code/frontend"]);
  await fixture.click("Add folders");
  for (const name of ["   ", "a".repeat(101), "invalid\u0001name", "invalid\u0085name"]) {
    await fixture.rename(name);
    assert.equal(fixture.button("Create project").props.disabled, true);
    assert.equal(fixture.input().props["aria-invalid"], true);
  }
  await fixture.rename("  Storefront  ");
  await fixture.click("Create project");
  assert.equal(fixture.requests[0].name, "Storefront");
});

test("Enter submits only from the name field after composition, without modifier keys", async (t) => {
  const attempts = [];
  const fixture = await mount(t, {
    onCreate: async (request) => {
      attempts.push(request);
      throw new Error("Retry");
    },
  });
  fixture.selections.push(["/code/frontend"]);
  await fixture.click("Add folders");
  const key = async (overrides = {}) => {
    await act(async () => {
      fixture.input().props.onKeyDown({
        key: "Enter",
        nativeEvent: {},
        preventDefault() {},
        ...overrides,
      });
    });
  };
  await act(async () => fixture.input().props.onCompositionStart());
  await key();
  await act(async () => fixture.input().props.onCompositionEnd());
  await key({ nativeEvent: { isComposing: true } });
  await key({ nativeEvent: { keyCode: 229 } });
  for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) await key({ [modifier]: true });
  await key({ key: "Escape" });
  assert.equal(attempts.length, 0);
  for (const node of fixture.renderer.root.findAll((node) => node.type === "section" || node.type === "li")) {
    assert.equal(node.props.onKeyDown, undefined);
  }
  await key();
  assert.equal(attempts.length, 1);
});

test("closing and reopening discards the previous draft", async (t) => {
  const fixture = await mount(t);
  fixture.selections.push(["/code/frontend"]);
  await fixture.click("Add folders");
  await fixture.rename("Old project");
  await fixture.click("Cancel");
  assert.equal(fixture.closes, 1);
  await fixture.update({ open: false });
  assert.equal(fixture.renderer.toJSON(), null);
  await fixture.update({ open: true });
  assert.equal(fixture.input().props.value, "");
  assert.equal(fixture.renderer.root.findAllByType("li").length, 0);
  assert.equal(fixture.button("Create project").props.disabled, true);
});

test("a pending native picker blocks duplicate launches and Escape, then restores the draft on cancel", async (t) => {
  const selection = deferred();
  let calls = 0;
  const fixture = await mount(t, {
    selectDirectories: () => {
      calls += 1;
      return selection.promise;
    },
  });
  const add = fixture.button("Add folders").props.onClick;
  let pending;
  await act(async () => {
    pending = add();
  });
  await act(async () => {
    await add();
    fixture.documentListeners.get("keydown")?.forEach((listener) => listener({ key: "Escape" }));
  });
  assert.equal(calls, 1);
  assert.equal(fixture.closes, 0);
  assert.equal(fixture.button("Create project").props.disabled, true);
  assert.match(text(fixture.renderer.toJSON()), /Choosing folders/);
  await act(async () => {
    selection.resolve(null);
    await pending;
  });
  assert.equal(fixture.button("Add folders").props.disabled, false);
  assert.equal(fixture.input().props.value, "");
});

test("adds a folder from a paired host's authorized roots and makes the project multi-machine", async (t) => {
  const fixture = await mount(t, { hosts: [{ hostId: "host-b", label: "PC-B" }] });
  await fixture.settle();
  assert.ok(fixture.button("Add"), "remote controls appear when a host is paired");
  await fixture.choose("Choose a folder", "service");
  await fixture.click("Add");
  assert.equal(fixture.renderer.root.findAllByType("li").length, 1);
  assert.match(text(fixture.renderer.toJSON()), /On PC-B/);
  // Only remote folders: creation is allowed and uses the remote folder as primary.
  assert.equal(fixture.input().props.value, "service");
  assert.equal(fixture.button("Create project").props.disabled, false);
  assert.match(text(fixture.renderer.toJSON()), /Remote-only project/);

  // Adding a local folder promotes it to primary even though the remote one was added first.
  fixture.selections.push(["/code/frontend"]);
  await fixture.click("Add folders");
  assert.equal(fixture.input().props.value, "frontend");
  const row = fixture.renderer.root.findAllByType("li").find((node) => text(node).includes("/code/frontend"));
  assert.match(text(row), /Primary folder/);
  assert.equal(
    row.findAllByType("button").some((node) => text(node) === "Make primary"),
    false,
  );
  // The project is inherently shared once it spans two computers.
  const checkbox = fixture.renderer.root.findAllByType("input").find((node) => node.props.type === "checkbox");
  assert.equal(checkbox.props.checked, true);
  assert.equal(checkbox.props.disabled, true);
  assert.match(text(fixture.renderer.toJSON()), /Multi-machine project/);

  // The same host + path is a duplicate.
  await fixture.choose("Choose a folder", "service");
  await fixture.click("Add");
  assert.match(text(fixture.renderer.toJSON()), /That folder is already in this project/);

  // Roles are metadata the session prompt uses to orient the model.
  await fixture.choose("Folder role", "Backend");

  await fixture.click("Create project");
  assert.equal(fixture.requests.length, 1);
  const request = fixture.requests[0];
  assert.deepEqual(
    request.roots.map((root) => ({ path: root.path, hostId: root.hostId, role: root.role })),
    [
      { path: "D:\\work\\service", hostId: "host-b", role: "backend" },
      { path: "/code/frontend", hostId: undefined, role: undefined },
    ],
  );
  assert.equal(request.primaryRootId, request.roots[1].id);
  assert.equal(request.shared, true, "a project with a remote folder is always shared");
  assert.equal(fixture.closes, 1);
});

test("explains when the paired host has no project folders", async (t) => {
  const empty = await mount(t, {
    hosts: [{ hostId: "host-b", label: "PC-B", online: true }],
    loadRemoteRoots: async () => [],
  });
  await empty.settle();
  assert.match(text(empty.renderer.toJSON()), /has no folders authorized for projects yet/);
  assert.equal(empty.button("Add").props.disabled, true);
});

test("reports a failed folder listing from a paired host", async (t) => {
  const failed = await mount(t, {
    hosts: [{ hostId: "host-b", label: "PC-B", online: true }],
    loadRemoteRoots: async () => {
      throw new Error("offline");
    },
  });
  await failed.settle();
  assert.match(text(failed.renderer.toJSON()), /Could not load folders from that computer/);
  assert.equal(failed.button("Add").props.disabled, true);
});

test("a dialog without paired hosts never shows the remote folder controls", async (t) => {
  const fixture = await mount(t);
  assert.equal(fixture.inputs().length, 1);
  assert.equal(fixture.button("Add"), undefined);
  assert.doesNotMatch(text(fixture.renderer.toJSON()), /another computer/i);
});

test("labels paired hosts with their reachability and refreshes the list on demand", async (t) => {
  let refreshes = 0;
  const fixture = await mount(t, {
    hosts: [
      { hostId: "host-b", label: "PC-B", online: true },
      { hostId: "host-c", label: "PC-C", online: false },
    ],
    onRefreshHosts: async () => {
      refreshes += 1;
    },
  });
  assert.match(text(fixture.renderer.toJSON()), /PC-B · Online/);
  // A refresh that reports the selected host as offline must relabel the trigger.
  await fixture.update({ hosts: [{ hostId: "host-b", label: "PC-B", online: false }] });
  assert.match(text(fixture.renderer.toJSON()), /PC-B · Offline/);
  await fixture.click("Refresh computer status");
  assert.equal(refreshes, 1);
});

test("sharing is opt-in and offered only when a computer is linked", async (t) => {
  const fixture = await mount(t, { hosts: [{ hostId: "host-b", label: "PC-B", online: true }] });
  assert.match(text(fixture.renderer.toJSON()), /Share with linked computers/);
  fixture.selections.push(["/code/frontend"]);
  await fixture.click("Add folders");
  await act(async () => fixture.input().props.onChange({ target: { value: "Shared project" } }));
  const box = fixture.renderer.root.findAllByType("input").find((node) => node.props.type === "checkbox");
  assert.ok(box);
  await act(async () => box.props.onChange({ target: { checked: true } }));
  await fixture.click("Create project");
  assert.equal(fixture.requests[0].shared, true);
});

test("keeps the chosen host across a refresh and falls back when it disappears", async (t) => {
  const fixture = await mount(t, {
    hosts: [
      { hostId: "host-b", label: "PC-B", online: true },
      { hostId: "host-c", label: "PC-C", online: false },
    ],
    loadRemoteRoots: async (hostId) => [
      { path: hostId === "host-c" ? "D:\\work\\pc-c" : "D:\\work\\service", label: "service" },
    ],
  });
  await fixture.settle();
  await fixture.choose("Choose a folder", "service");
  await fixture.click("Add");
  assert.match(text(fixture.renderer.toJSON()), /On PC-B/);

  // A refresh that keeps PC-B must not reset the selection or lose the folder.
  await fixture.update({
    hosts: [
      { hostId: "host-b", label: "PC-B", online: true },
      { hostId: "host-c", label: "PC-C", online: true },
    ],
  });
  assert.match(text(fixture.renderer.toJSON()), /On PC-B/);

  // Losing the selected host moves the picker to the remaining one.
  await fixture.update({ hosts: [{ hostId: "host-c", label: "PC-C", online: true }] });
  await fixture.settle();
  assert.match(text(fixture.renderer.toJSON()), /PC-C · Online/);
  assert.doesNotMatch(text(fixture.renderer.toJSON()), /PC-B · Online/);
  await fixture.choose("Choose a folder", "pc-c");
  await fixture.click("Add");
  assert.match(text(fixture.renderer.toJSON()), /On PC-C/);
});

test("edit mode locks remote roots, protects the last local root, and submits onUpdate", async (t) => {
  const updates = [];
  const editingProject = {
    id: "proj:shared-edit",
    name: "MultiHost",
    primaryRootId: "r-local",
    roots: [
      { id: "r-local", path: "/code/front", role: "frontend" },
      { id: "r-remote", path: "C:\\server", hostId: "host-b", role: "backend" },
    ],
    shared: true,
    ownerHostId: "host-a",
    revision: 2,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
  };
  const fixture = await mount(t, {
    editingProject,
    hosts: [{ hostId: "host-b", label: "PC-B", online: true }],
    onUpdate: async (request) => {
      updates.push(request);
    },
  });

  // Remote root is read-only and has no Remove button.
  const remoteRow = fixture.renderer.root.findAllByType("li").find((node) => text(node).includes("C:\\server"));
  assert.match(text(remoteRow), /Edit this folder on that computer/);
  assert.equal(
    remoteRow.findAllByType("button").some((node) => (node.props["aria-label"] ?? "").includes("Remove folder")),
    false,
  );

  // Only one local folder -> its Remove button is disabled with hint.
  const localRow = fixture.renderer.root.findAllByType("li").find((node) => text(node).includes("/code/front"));
  const removeLocal = localRow.find(
    (node) => node.type === "button" && (node.props["aria-label"] ?? "").includes("Remove folder"),
  );
  assert.equal(removeLocal.props.disabled, true);
  assert.match(removeLocal.props.title, /Keep at least one folder on this computer/);

  await fixture.rename("MultiHost v2");
  fixture.selections.push(["/code/extra"]);
  await fixture.click("Add folders");
  await fixture.click("Save");

  assert.equal(updates.length, 1);
  assert.equal(updates[0].projectId, "proj:shared-edit");
  assert.equal(updates[0].name, "MultiHost v2");
  assert.deepEqual(
    updates[0].localRoots.map((r) => ({ path: r.path })),
    [{ path: "/code/front" }, { path: "/code/extra" }],
  );
  assert.equal(fixture.closes, 1);
});

test("edit mode allows appending a local folder onto a pure-remote project", async (t) => {
  const updates = [];
  const editingProject = {
    id: "proj:remote-only-edit",
    name: "RemoteApp",
    primaryRootId: "r-remote",
    roots: [{ id: "r-remote", path: "C:\\server", hostId: "host-b", role: "backend" }],
    shared: true,
    ownerHostId: "host-b",
    revision: 1,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
  };
  const fixture = await mount(t, {
    editingProject,
    hosts: [{ hostId: "host-b", label: "PC-B", online: true }],
    onUpdate: async (request) => {
      updates.push(request);
    },
  });
  assert.match(text(fixture.renderer.toJSON()), /remote-only project\. You can rename it or add a local folder/i);

  // Can append a local folder and become the local primary root.
  fixture.selections.push(["/code/local-client"]);
  await fixture.click("Add folders");
  await fixture.click("Save");

  assert.equal(updates.length, 1);
  assert.equal(updates[0].localPrimaryRootId, updates[0].localRoots[0].id);
  assert.deepEqual(
    updates[0].localRoots.map((r) => ({ path: r.path })),
    [{ path: "/code/local-client" }],
  );
});
