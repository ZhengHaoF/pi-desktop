import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const { createProjectHandlers } = await importTestBundle("src/agent-host/handlers/projects", {
  packages: "external",
  stdin: {
    contents: 'export { createProjectHandlers } from "./projects.ts";',
    resolveDir: import.meta.dirname,
    sourcefile: "project-handlers-test-entry.ts",
    loader: "ts",
  },
});
const { DesktopProjectRegistry } = await importTestBundle("src/agent-host/project-registry", {
  packages: "external",
  stdin: {
    contents: 'export { DesktopProjectRegistry } from "../../agent-host/project-registry.ts";',
    resolveDir: import.meta.dirname,
    sourcefile: "project-registry-test-entry.ts",
    loader: "ts",
  },
});

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "project-handlers-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "repo");
  mkdirSync(root);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const allowed = [];
  const migrations = [];
  const sessions = [{ id: "history", cwd: root }];
  const handlers = createProjectHandlers({
    registry,
    listSessions: async () => sessions,
    migrateSessions: async (items) => {
      migrations.push(items);
    },
    resolveProjectRoot: async () => root,
    allowRoot: (directory) => allowed.push(directory),
  });
  return { dir, root, registry, allowed, migrations, sessions, handlers };
}

test("legacy cache import resolves worktree groups and remains incremental after discovery", async (t) => {
  const { root, registry, handlers, migrations, sessions } = fixture(t);
  const worktree = path.join(root, "..", "checkout");
  const imported = await handlers.importLegacy({ paths: [worktree, root] });
  assert.equal(imported.projects.length, 1);
  const id = imported.projects[0].id;
  assert.equal(imported.mappings[worktree], id);
  assert.equal(imported.mappings[root], id);
  assert.deepEqual(migrations, [sessions, sessions]);

  const reimported = await handlers.importLegacy({ paths: [worktree] });
  assert.equal(reimported.mappings[worktree], id);
  assert.equal((await registry.list()).length, 1);
});

test("draft validation grants no file roots; saved project reads grant only its valid roots", async (t) => {
  const { root, registry, handlers, allowed, migrations } = fixture(t);
  const validation = await handlers.validateRoots({ paths: [root] });
  assert.equal(validation[0].error, undefined);
  assert.deepEqual(allowed, []);
  const created = await handlers.create({
    requestId: "create-once",
    name: "Shop",
    roots: [{ id: "root", path: root }],
    primaryRootId: "root",
  });
  assert.equal(allowed.length, 1);
  const projects = await handlers.list();
  assert.equal(projects[0].id, created.id);
  assert.equal(migrations.length, 1);
  assert.equal(await handlers.get({ projectId: "missing" }), null);
  assert.equal((await registry.list()).length, 1);
});

test("projects.create with createDirectory creates the folder before authorizing it", async (t) => {
  const { dir, handlers, allowed } = fixture(t);
  const fresh = path.join(dir, "fresh-app", "nested");
  const project = await handlers.create({
    requestId: "handler-mkdir",
    name: "Fresh",
    roots: [{ id: "root", path: fresh }],
    primaryRootId: "root",
    createDirectory: true,
  });
  assert.ok(statSync(fresh).isDirectory());
  assert.equal(project.roots[0].path, realpathSync(fresh));
  assert.ok(allowed.includes(realpathSync(fresh)), "authorize runs after mkdir");

  // Without createDirectory the same missing path still fails cleanly.
  const missing = path.join(dir, "still-missing");
  await assert.rejects(
    handlers.create({
      requestId: "handler-strict",
      name: "Strict",
      roots: [{ id: "root", path: missing }],
      primaryRootId: "root",
    }),
    /unavailable/,
  );
  assert.equal(existsSync(missing), false);
  await assert.rejects(
    handlers.create({
      requestId: "handler-relative",
      name: "Relative",
      roots: [{ id: "root", path: "relative/path" }],
      primaryRootId: "root",
      createDirectory: true,
    }),
    /absolute/,
  );
});

test("invalid legacy input fails before migration or persistence", async (t) => {
  const { handlers, registry, migrations } = fixture(t);
  for (const paths of [null, [""], ["a\0b"], [42]]) {
    await assert.rejects(() => handlers.importLegacy({ paths }), /directory paths/);
  }
  await assert.rejects(() => handlers.get({ projectId: "" }), /Project ID/);
  assert.deepEqual(migrations, []);
  assert.deepEqual(await registry.list(), []);
});

test("projects.hosts reports paired hosts, empty when the plane is off", async (t) => {
  const { dir, root } = fixture(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const base = {
    registry,
    listSessions: async () => [],
    migrateSessions: async () => {},
    resolveProjectRoot: async () => root,
    allowRoot: () => {},
  };
  assert.deepEqual(await createProjectHandlers(base).hosts(), { hosts: [] });
  assert.deepEqual(
    await createProjectHandlers({
      ...base,
      hosts: async () => [
        { hostId: "host-b", label: "PC-B", online: true, state: "online" },
        { hostId: "host-c", online: false, state: "syncing" },
      ],
    }).hosts(),
    {
      hosts: [
        { hostId: "host-b", label: "PC-B", online: true, state: "online" },
        { hostId: "host-c", online: false, state: "syncing" },
      ],
    },
  );
});

test("projects.hostRoots asks the selected host for its authorized folders", async (t) => {
  const { dir, root } = fixture(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const seen = [];
  const base = {
    registry,
    listSessions: async () => [],
    migrateSessions: async () => {},
    resolveProjectRoot: async () => root,
    allowRoot: () => {},
  };
  assert.deepEqual(await createProjectHandlers(base).hostRoots({ hostId: "host-b" }), { roots: [] });
  const handlers = createProjectHandlers({
    ...base,
    hostRoots: async (hostId) => {
      seen.push(hostId);
      return [{ path: "D:\\work\\service", label: "service" }];
    },
  });
  assert.deepEqual(await handlers.hostRoots({ hostId: "host-b" }), {
    roots: [{ path: "D:\\work\\service", label: "service" }],
  });
  assert.deepEqual(seen, ["host-b"]);
  await assert.rejects(() => handlers.hostRoots({ hostId: "" }), /computer id/);
});

test("a new project is announced to the sync port while a remote primary is refused", async (t) => {
  const { dir, root } = fixture(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const created = [];
  const handlers = createProjectHandlers({
    registry,
    listSessions: async () => [],
    migrateSessions: async () => {},
    resolveProjectRoot: async () => root,
    allowRoot: () => {},
    onProjectCreated: (project) => created.push(project),
  });
  const project = await handlers.create({
    requestId: "announced",
    name: "Shop",
    roots: [{ id: "root", path: root }],
    primaryRootId: "root",
  });
  assert.deepEqual(
    created.map((item) => item.id),
    [project.id],
  );
  const oldUserData = process.env.PI_DESKTOP_USER_DATA;
  process.env.PI_DESKTOP_USER_DATA = path.join(dir, "user-data");
  t.after(() => {
    if (oldUserData === undefined) delete process.env.PI_DESKTOP_USER_DATA;
    else process.env.PI_DESKTOP_USER_DATA = oldUserData;
  });
  // Pure-remote projects can be created directly and return a local anchor sessionCwd.
  const remoteOnly = await handlers.create({
    requestId: "remote-only",
    name: "Remote",
    roots: [{ id: "r", path: "D:\\builds\\svc", hostId: "host-b" }],
    primaryRootId: "r",
  });
  assert.equal(remoteOnly.shared, true);
  assert.equal(remoteOnly.primaryRootId, "r");
  assert.ok(remoteOnly.sessionCwd?.includes("remote-workspaces"));
  assert.equal(created.length, 2);

  // Mixed local + remote projects still require a local primary root.
  await assert.rejects(
    handlers.create({
      requestId: "mixed-remote-primary",
      name: "MixedRemote",
      roots: [
        { id: "l", path: root },
        { id: "r", path: "D:\\builds\\svc", hostId: "host-b" },
      ],
      primaryRootId: "r",
    }),
    /primary project root must be a local folder/,
  );
  assert.equal(created.length, 2);
});

test("projects.list and projects.get attach sessionCwd only for pure-remote replicas", async (t) => {
  const { dir, root, registry, handlers, allowed } = fixture(t);
  const oldUserData = process.env.PI_DESKTOP_USER_DATA;
  process.env.PI_DESKTOP_USER_DATA = path.join(dir, "user-data");
  t.after(() => {
    if (oldUserData === undefined) delete process.env.PI_DESKTOP_USER_DATA;
    else process.env.PI_DESKTOP_USER_DATA = oldUserData;
  });

  const localProject = await handlers.create({
    requestId: "local-only",
    name: "Local",
    roots: [{ id: "r1", path: root }],
    primaryRootId: "r1",
  });
  await registry.applyRemoteProject("host-b", {
    id: "proj:remote-replica",
    name: "Server",
    roots: [{ id: "r-remote", path: "C:\\server", hostId: "host-b", role: "backend" }],
    primaryRootId: "r-remote",
    shared: true,
    ownerHostId: "host-b",
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const listed = await handlers.list();
  const localItem = listed.find((item) => item.id === localProject.id);
  const remoteItem = listed.find((item) => item.id === "proj:remote-replica");
  assert.equal(localItem.sessionCwd, undefined);
  assert.equal(typeof remoteItem.sessionCwd, "string");
  assert.ok(remoteItem.sessionCwd.includes("remote-workspaces"));
  const fetched = await handlers.get({ projectId: "proj:remote-replica" });
  assert.equal(fetched.sessionCwd, remoteItem.sessionCwd);
  assert.ok(!allowed.some((entry) => entry.includes("server")), "remote root paths are never authorized locally");
});

test("projects.delete removes the project, deletes bound sessions, cleans empty remote workspace, and notifies sync", async (t) => {
  const { dir, root, registry } = fixture(t);
  const oldUserData = process.env.PI_DESKTOP_USER_DATA;
  process.env.PI_DESKTOP_USER_DATA = path.join(dir, "user-data");
  t.after(() => {
    if (oldUserData === undefined) delete process.env.PI_DESKTOP_USER_DATA;
    else process.env.PI_DESKTOP_USER_DATA = oldUserData;
  });

  await registry.applyRemoteProject("host-b", {
    id: "proj:delete-me",
    name: "Server",
    roots: [{ id: "r-remote", path: "C:\\server", hostId: "host-b", role: "backend" }],
    primaryRootId: "r-remote",
    shared: true,
    ownerHostId: "host-b",
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await registry.bindSession("s-bound", "proj:delete-me", {
    cwd: path.join(dir, "user-data", "remote-workspaces", "proj_delete-me"),
    roots: [{ id: "r-remote", path: "C:\\server", hostId: "host-b" }],
    primaryRootId: "r-remote",
  });

  const deletedSessions = [];
  const deletedProjects = [];
  const handlers = createProjectHandlers({
    registry,
    listSessions: async () => [
      { id: "s-bound", cwd: root, projectId: "proj:delete-me" },
      { id: "s-listed", cwd: root, projectId: "proj:delete-me" },
    ],
    migrateSessions: async () => {},
    resolveProjectRoot: async () => root,
    allowRoot: () => {},
    selfHostId: () => "host-a",
    deleteSession: async (id) => {
      deletedSessions.push(id);
    },
    onProjectDeleted: (project) => {
      deletedProjects.push(project.id);
    },
  });

  // Trigger creation of empty remote workspace anchor, then delete the project.
  await handlers.get({ projectId: "proj:delete-me" });
  const result = await handlers.delete({ projectId: "proj:delete-me" });
  assert.equal(result.deleted, true);
  assert.deepEqual(result.deletedSessionIds.sort(), ["s-bound", "s-listed"]);
  assert.deepEqual(deletedSessions.sort(), ["s-bound", "s-listed"]);
  assert.deepEqual(deletedProjects, ["proj:delete-me"]);
  assert.equal(await registry.get("proj:delete-me"), null);
  assert.deepEqual(await handlers.delete({ projectId: "missing" }), { deleted: false, deletedSessionIds: [] });
});

test("projects.update authorizes added local roots and notifies publishUpdate or unshare", async (t) => {
  const { dir, root, registry } = fixture(t);
  const second = path.join(dir, "second");
  mkdirSync(second);

  const allowed = [];
  const updatedProjects = [];
  const unsharedProjects = [];
  const handlers = createProjectHandlers({
    registry,
    listSessions: async () => [],
    migrateSessions: async () => {},
    resolveProjectRoot: async () => root,
    allowRoot: (directory) => allowed.push(directory),
    selfHostId: () => "host-a",
    onProjectUpdated: (project) => updatedProjects.push(project.id),
    onProjectUnshared: (project) => unsharedProjects.push(project.id),
  });

  const created = await handlers.create({
    requestId: "upd-handler-1",
    name: "Repo",
    roots: [{ id: "r1", path: root }],
    primaryRootId: "r1",
    shared: true,
  });

  const updated = await handlers.update({
    projectId: created.id,
    name: "Repo v2",
    localRoots: [
      { id: "r1", path: root },
      { id: "r2", path: second, role: "backend" },
    ],
    localPrimaryRootId: "r2",
    shared: true,
  });
  assert.equal(updated.name, "Repo v2");
  assert.ok(allowed.includes(second));
  assert.deepEqual(updatedProjects, [created.id]);
  assert.deepEqual(unsharedProjects, []);

  await handlers.update({
    projectId: created.id,
    name: "Repo Private",
    localRoots: [{ id: "r2", path: second }],
    localPrimaryRootId: "r2",
    shared: false,
  });
  assert.deepEqual(unsharedProjects, [created.id]);
});
