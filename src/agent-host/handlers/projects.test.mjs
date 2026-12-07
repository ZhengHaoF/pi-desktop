import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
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
        { hostId: "host-b", label: "PC-B", online: true },
        { hostId: "host-c", online: false },
      ],
    }).hosts(),
    {
      hosts: [
        { hostId: "host-b", label: "PC-B", online: true },
        { hostId: "host-c", online: false },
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
  // The dialog cannot build this, but the host must refuse it independently.
  await assert.rejects(
    handlers.create({
      requestId: "remote-primary",
      name: "Remote",
      roots: [{ id: "r", path: "D:\\builds\\svc", hostId: "host-b" }],
      primaryRootId: "r",
    }),
    /primary project root must be a local folder/,
  );
  assert.equal(created.length, 1);
});
