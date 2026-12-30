import { importTestBundle } from "#test-bundle";
import { createDeferred } from "#test-timing";
import assert from "node:assert/strict";
import fs, {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const { DesktopProjectRegistry } = await importTestBundle("src/agent-host/project-registry", {
  packages: "external",
  stdin: {
    contents: 'export { DesktopProjectRegistry } from "./project-registry.ts";',
    resolveDir: import.meta.dirname,
    sourcefile: "project-registry-test-entry.ts",
    loader: "ts",
  },
});

function temporaryRoot(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-project-registry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Roots must exist: create() validates each root as an existing directory.
  mkdirSync(path.join(dir, "frontend"), { recursive: true });
  mkdirSync(path.join(dir, "backend"), { recursive: true });
  mkdirSync(path.join(dir, "second"), { recursive: true });
  mkdirSync(path.join(dir, "a"), { recursive: true });
  mkdirSync(path.join(dir, "b"), { recursive: true });
  mkdirSync(path.join(dir, "old-one"), { recursive: true });
  return dir;
}

function projectRequest(dir, requestId = "request", name = "Project") {
  return { requestId, name, roots: [{ id: "root", path: dir }], primaryRootId: "root" };
}

function failFileOperation(t, operation, shouldFail) {
  const original = fs[operation];
  const replacement = t.mock.method(fs, operation, (...args) => {
    if (shouldFail(...args)) throw Object.assign(new Error(`Injected ${operation} failure`), { code: "EACCES" });
    return original(...args);
  });
  syncBuiltinESMExports();
  return () => {
    replacement.mock.restore();
    syncBuiltinESMExports();
  };
}

test("create counts Unicode code points and validates request identifiers", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const name = "😀".repeat(80);
  assert.equal((await registry.create(projectRequest(dir, "unicode", name))).name, name);
  await assert.rejects(registry.create(projectRequest(dir, "too-long", "😀".repeat(81))), /name/i);
  for (const requestId of [null, "", "   ", 1, "bad\u0000id"]) {
    await assert.rejects(registry.create(projectRequest(dir, requestId)), /request/i);
  }
  await assert.rejects(registry.create({ ...projectRequest(dir), requestId: undefined }), /request/i);
  assert.equal((await registry.list()).length, 1);
});

test("createDirectory creates missing local roots and reports only newly created empty ones for trust", async (t) => {
  const dir = temporaryRoot(t);
  const trusted = [];
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"), {
    onDirectoryCreated: (canonicalPath) => trusted.push(canonicalPath),
  });
  const nested = path.join(dir, "brand", "new-app");
  const request = {
    requestId: "mkdir-1",
    name: "New App",
    roots: [{ id: "root", path: nested }],
    primaryRootId: "root",
    createDirectory: true,
  };
  const project = await registry.create(request);
  assert.ok(fs.statSync(nested).isDirectory());
  assert.equal(project.roots[0].path, realpathSync(nested));
  assert.deepEqual(trusted, [realpathSync(nested)]);

  // An idempotent retry reports nothing new.
  assert.equal((await registry.create(request)).id, project.id);
  assert.deepEqual(trusted, [realpathSync(nested)]);

  // A pre-existing non-empty directory is untouched and never reported.
  const existing = path.join(dir, "frontend");
  writeFileSync(path.join(existing, "keep.txt"), "keep");
  await registry.create({
    requestId: "mkdir-2",
    name: "Existing",
    roots: [{ id: "root", path: existing }],
    primaryRootId: "root",
    createDirectory: true,
  });
  assert.equal(readFileSync(path.join(existing, "keep.txt"), "utf8"), "keep");
  assert.deepEqual(trusted, [realpathSync(nested)]);
});

test("createDirectory rejects relative paths and non-directory targets; omitted stays strict", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const missing = path.join(dir, "not-created");
  await assert.rejects(
    registry.create({
      requestId: "strict-1",
      name: "Strict",
      roots: [{ id: "root", path: missing }],
      primaryRootId: "root",
    }),
    /unavailable/,
  );
  await assert.rejects(
    registry.create({
      requestId: "strict-1b",
      name: "Strict",
      roots: [{ id: "root", path: missing }],
      primaryRootId: "root",
      createDirectory: false,
    }),
    /unavailable/,
  );
  assert.equal(fs.existsSync(missing), false);
  await assert.rejects(
    registry.create({
      requestId: "strict-2",
      name: "Strict",
      roots: [{ id: "root", path: "relative/path" }],
      primaryRootId: "root",
      createDirectory: true,
    }),
    /absolute/,
  );
  const fileTarget = path.join(dir, "a-file");
  writeFileSync(fileTarget, "x");
  await assert.rejects(
    registry.create({
      requestId: "strict-3",
      name: "Strict",
      roots: [{ id: "root", path: fileTarget }],
      primaryRootId: "root",
      createDirectory: true,
    }),
    /not a directory/,
  );
  await assert.rejects(
    registry.create({
      requestId: "strict-4",
      name: "Strict",
      roots: [{ id: "root", path: missing }],
      primaryRootId: "root",
      createDirectory: "yes",
    }),
    /createDirectory must be a boolean/,
  );
  assert.equal(fs.existsSync(missing), false);
});

test("createDirectory never creates remote roots on this machine", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const localPath = path.join(dir, "local-new");
  const remotePath = path.join(dir, "remote-root");
  const project = await registry.create({
    requestId: "remote-1",
    name: "Mixed",
    roots: [
      { id: "local", path: localPath },
      { id: "remote", path: remotePath, hostId: "host-b" },
    ],
    primaryRootId: "local",
    createDirectory: true,
  });
  assert.ok(fs.statSync(localPath).isDirectory());
  assert.equal(fs.existsSync(remotePath), false);
  assert.equal(project.roots.find((root) => root.id === "remote")?.path, remotePath);
});

test("projects are private by default and only shared ones expose local folders", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const privateProject = await registry.create(projectRequest(dir, "private"));
  assert.equal(privateProject.shared, false);
  assert.deepEqual(registry.sharedLocalRoots(), []);

  const shared = await registry.create({ ...projectRequest(dir, "shared-project", "Shared"), shared: true });
  assert.equal(shared.shared, true);
  assert.deepEqual(registry.sharedLocalRoots(), [realpathSync(dir)]);

  // Pre-M4 documents carry no flag: a project that already had a remote folder
  // keeps the old "shared" meaning instead of being silently unpublished.
  const file = path.join(dir, "legacy.json");
  const now = new Date().toISOString();
  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      projects: [
        {
          id: "proj:legacy",
          name: "Legacy",
          roots: [
            { id: "local", path: realpathSync(dir) },
            { id: "remote", path: "C:\\far", hostId: "host-b" },
          ],
          primaryRootId: "local",
          revision: 1,
          createdAt: now,
          updatedAt: now,
        },
      ],
      bindings: {},
      createRequests: {},
    }),
  );
  const legacy = new DesktopProjectRegistry(file);
  const loaded = await legacy.list();
  assert.equal(loaded[0].shared, undefined);
  assert.deepEqual(legacy.sharedLocalRoots(), [realpathSync(dir)]);
});

test("roots validation checks readability, duplicates, and canonical aliases", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const canonical = realpathSync(dir);
  const restore = failFileOperation(t, "accessSync", (candidate) => candidate === canonical);
  try {
    assert.match((await registry.validateRoots([dir]))[0].error, /read|access/i);
    await assert.rejects(registry.create(projectRequest(dir)), /read|access|unavailable/i);
  } finally {
    restore();
  }
  const alias = path.join(dir, "alias");
  symlinkSync(path.join(dir, "frontend"), alias, process.platform === "win32" ? "junction" : "dir");
  const validation = await registry.validateRoots([path.join(dir, "frontend"), alias]);
  assert.ok(validation[0].canonicalPath);
  assert.match(validation[1].error, /duplicate/i);
  await assert.rejects(
    registry.create({
      ...projectRequest(dir),
      roots: [
        { id: "root", path: path.join(dir, "frontend") },
        { id: "alias", path: alias },
      ],
    }),
    /duplicate/i,
  );
});

test("single-writer queue preserves ordered reads and writes after an asynchronous failure", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  const entered = createDeferred();
  const release = createDeferred();
  t.after(() => release.resolve());
  const validateRoots = registry.validateRoots.bind(registry);
  let failFirstValidation = true;
  registry.validateRoots = async (roots) => {
    if (failFirstValidation) {
      failFirstValidation = false;
      entered.resolve();
      await release.promise;
      throw new Error("Injected asynchronous validation failure");
    }
    return validateRoots(roots);
  };

  const failed = assert.rejects(registry.create(projectRequest(dir, "failed")), /asynchronous validation failure/);
  await entered.promise;
  const afterFailure = registry.list();
  const first = registry.create(projectRequest(dir, "first", "First"));
  const betweenWrites = registry.list();
  const second = registry.create(projectRequest(dir, "second", "Second"));
  const afterWrites = registry.list();
  release.resolve();

  await failed;
  assert.deepEqual(await afterFailure, []);
  const firstProject = await first;
  assert.deepEqual(
    (await betweenWrites).map((project) => project.id),
    [firstProject.id],
  );
  const secondProject = await second;
  const expected = [firstProject.id, secondProject.id];
  assert.deepEqual(
    (await afterWrites).map((project) => project.id),
    expected,
  );
  assert.deepEqual(
    (await new DesktopProjectRegistry(file).list()).map((project) => project.id),
    expected,
  );
});

test("failed persistence leaves cached projects intact and cleans staging files", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  await registry.create(projectRequest(dir));
  await registry.list();
  const original = readFileSync(file, "utf8");
  const restore = failFileOperation(t, "renameSync", (_from, to) => to === file);
  try {
    await assert.rejects(
      registry.migrateLegacyGroups([{ legacyKey: "old-group", name: "Old", rootPath: path.join(dir, "old-one") }]),
      /failure/,
    );
    assert.equal((await registry.list()).length, 1);
    assert.equal(readFileSync(file, "utf8"), original);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.startsWith(".projects-")),
      [],
    );
  } finally {
    restore();
  }
  assert.equal(
    (await registry.migrateLegacyGroups([{ legacyKey: "old-group", name: "Old", rootPath: path.join(dir, "old-one") }]))
      .length,
    1,
  );
  assert.equal((await registry.list()).length, 2);
});

test("malformed registry structures cannot be silently rewritten", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  const project = await registry.create(projectRequest(dir));
  const valid = JSON.parse(readFileSync(file, "utf8"));
  const malformed = [
    { ...valid, projects: [...valid.projects, { id: "broken" }] },
    { ...valid, projects: [...valid.projects, project] },
    { ...valid, bindings: [] },
    {
      ...valid,
      bindings: { session: { projectId: project.id, context: { cwd: dir, roots: [], primaryRootId: "bad" } } },
    },
    { ...valid, legacyProjectMap: { old: "missing-id" } },
  ];
  for (const document of malformed) {
    const text = JSON.stringify(document);
    writeFileSync(file, text);
    const reloaded = new DesktopProjectRegistry(file);
    await assert.rejects(reloaded.list(), /registry/i);
    await assert.rejects(reloaded.create(projectRequest(dir, "new")), /registry/i);
    assert.equal(readFileSync(file, "utf8"), text);
  }
});

test("session snapshots are structurally checked, isolated, durable, and removable", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  const project = await registry.create(projectRequest(dir));
  const context = { cwd: dir, roots: project.roots, primaryRootId: project.primaryRootId };
  const invalid = [
    null,
    { ...context, cwd: "" },
    { ...context, cwd: "relative" },
    { ...context, roots: [] },
    { ...context, primaryRootId: "unknown" },
    {
      ...context,
      roots: [
        { id: "root", path: dir },
        { id: "root", path: path.join(dir, "second") },
      ],
    },
    { ...context, roots: [{ id: "root", path: "relative" }] },
  ];
  for (const snapshot of invalid)
    await assert.rejects(registry.bindSession("invalid", project.id, snapshot), /snapshot|context|root|cwd/i);
  await assert.rejects(registry.bindSession("", project.id, context), /session/i);
  await registry.bindSession("__proto__", project.id, context);
  context.cwd = path.join(dir, "second");
  context.roots[0].path = context.cwd;
  const saved = await registry.bindingFor("__proto__");
  assert.equal(saved.context.cwd, dir);
  assert.equal(saved.context.roots[0].path, realpathSync(dir));
  saved.context.roots[0].path = "mutated";
  const reloaded = new DesktopProjectRegistry(file);
  assert.equal((await reloaded.bindingFor("__proto__")).context.roots[0].path, realpathSync(dir));
  await reloaded.unbindSession("__proto__");
  await reloaded.unbindSession("__proto__");
  assert.equal(await new DesktopProjectRegistry(file).bindingFor("__proto__"), null);
});

test("legacy imports preserve unavailable roots, aliases, and late renderer caches", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  await registry.migrateLegacySessions([]);
  const missing = path.join(dir, "missing");
  const [first] = await registry.migrateLegacyGroups([{ legacyKey: "group-a", name: "Old", rootPath: missing }]);
  const [same] = await registry.migrateLegacyGroups([{ legacyKey: "group-b", name: "New label", rootPath: missing }]);
  assert.equal(same.id, first.id);
  assert.equal(same.name, "Old");
  const reloaded = new DesktopProjectRegistry(file);
  assert.equal(await reloaded.legacyProjectId(missing), first.id);
  assert.equal(await reloaded.legacyProjectId("group-a"), first.id);
  assert.equal(await reloaded.legacyProjectId("group-b"), first.id);
  assert.equal((await reloaded.get(first.id)).roots[0].path, missing);
  assert.equal((await reloaded.list()).length, 1);
});

test("legacy path comparison follows filesystem case semantics", async (t) => {
  const dir = temporaryRoot(t);
  const lower = path.join(dir, "case");
  const upper = path.join(dir, "CASE");
  mkdirSync(lower);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const [first] = await registry.migrateLegacyGroups([{ legacyKey: lower, name: "lower", rootPath: lower }]);
  if (fs.existsSync(upper)) {
    const [second] = await registry.migrateLegacyGroups([{ legacyKey: upper, name: "upper", rootPath: upper }]);
    assert.equal(second.id, first.id);
  } else {
    mkdirSync(upper);
    const [second] = await registry.migrateLegacyGroups([{ legacyKey: upper, name: "upper", rootPath: upper }]);
    assert.notEqual(second.id, first.id);
  }
});

test("host migration atomically binds original cwd and never steals explicit memberships", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  const modern = await registry.create(projectRequest(dir, "modern"));
  await registry.bindSession("explicit", modern.id, {
    cwd: dir,
    roots: modern.roots,
    primaryRootId: modern.primaryRootId,
  });
  const missingRoot = path.join(dir, "missing-repository");
  const worktree = path.join(dir, "missing-worktree");
  await registry.migrateLegacySessions([
    {
      path: missingRoot,
      name: "Historical",
      sessions: [
        { id: "history", cwd: worktree },
        { id: "explicit", cwd: worktree },
      ],
    },
  ]);
  const legacyId = await registry.legacyProjectId(missingRoot);
  assert.ok(legacyId);
  assert.notEqual(legacyId, modern.id);
  assert.equal((await registry.bindingFor("history")).context.cwd, worktree);
  assert.equal((await registry.bindingFor("history")).context.roots[0].path, missingRoot);
  assert.equal((await registry.bindingFor("explicit")).projectId, modern.id);
  const reloaded = new DesktopProjectRegistry(file);
  const unknown = path.join(dir, "unknown-later");
  await reloaded.migrateLegacySessions([
    { path: unknown, sessions: [{ id: "unassigned", cwd: unknown }] },
    { path: missingRoot, sessions: [{ id: "later-known", cwd: worktree }] },
  ]);
  assert.equal(await reloaded.bindingFor("unassigned"), null);
  assert.equal(await reloaded.legacyProjectId(unknown), undefined);
  assert.equal((await reloaded.bindingFor("later-known")).projectId, legacyId);
  const [late] = await reloaded.migrateLegacyGroups([{ legacyKey: unknown, rootPath: unknown, name: "Late cache" }]);
  await reloaded.migrateLegacySessions([{ path: unknown, sessions: [{ id: "unassigned", cwd: unknown }] }]);
  assert.equal((await reloaded.bindingFor("unassigned")).projectId, late.id);
});

test("failed host migration saves neither checkpoint nor partial project bindings", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  await registry.create(projectRequest(dir));
  const groups = [{ path: path.join(dir, "missing"), sessions: [{ id: "old", cwd: path.join(dir, "missing") }] }];
  const restore = failFileOperation(t, "renameSync", (_from, to) => to === file);
  try {
    await assert.rejects(registry.migrateLegacySessions(groups), /failure/);
    assert.equal((await registry.list()).length, 1);
    assert.equal(await registry.bindingFor("old"), null);
  } finally {
    restore();
  }
  await registry.migrateLegacySessions(groups);
  assert.ok(await new DesktopProjectRegistry(file).bindingFor("old"));
  assert.equal((await registry.list()).length, 2);
});

test("create persists a project with canonical roots and the requested primary root", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const created = await registry.create({
    requestId: "req-1",
    name: "Storefront",
    roots: [
      { id: "r1", path: path.join(dir, "frontend") },
      { id: "r2", path: path.join(dir, "backend") },
    ],
    primaryRootId: "r2",
  });
  assert.equal(created.name, "Storefront");
  assert.equal(created.roots.length, 2);
  assert.equal(created.primaryRootId, "r2");
  // Root paths are canonicalized by the host before persistence.
  for (const root of created.roots) assert.equal(path.isAbsolute(root.path), true);

  const reloaded = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const list = await reloaded.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, created.id);
  assert.equal(list[0].primaryRootId, "r2");
});

test("create is idempotent per requestId across registry instances", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const request = {
    requestId: "req-retry",
    name: "Same",
    roots: [{ id: "only", path: dir }],
    primaryRootId: "only",
  };
  const first = await new DesktopProjectRegistry(file).create(request);
  // A timed-out retry must not produce a second project.
  const second = await new DesktopProjectRegistry(file).create(request);
  assert.equal(second.id, first.id);
  const list = await new DesktopProjectRegistry(file).list();
  assert.equal(list.length, 1);
});

test("project IDs are independent of request IDs with a durable idempotency mapping", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const first = await new DesktopProjectRegistry(file).create(projectRequest(dir, "client-request"));
  assert.notEqual(first.id, "proj:client-request");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).createRequests["client-request"], first.id);
  const retry = await new DesktopProjectRegistry(file).create(projectRequest(dir, "client-request"));
  assert.equal(retry.id, first.id);
  const next = await new DesktopProjectRegistry(file).create(projectRequest(dir, first.id.slice("proj:".length)));
  assert.notEqual(next.id, first.id, "a different request must not alias a generated project ID");
});

test("legacy request-derived project IDs keep their identity on retry", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  await new DesktopProjectRegistry(file).create(projectRequest(dir, "old-request"));
  const document = JSON.parse(readFileSync(file, "utf8"));
  document.projects[0].id = "proj:old-request";
  delete document.createRequests;
  writeFileSync(file, JSON.stringify(document));
  const registry = new DesktopProjectRegistry(file);
  assert.equal((await registry.create(projectRequest(dir, "old-request"))).id, "proj:old-request");
  await registry.create(projectRequest(dir, "new-request"));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).createRequests["old-request"], "proj:old-request");
  assert.equal((await new DesktopProjectRegistry(file).list()).length, 2);
});

test("request mapping supports special object-property names", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  for (const requestId of ["__proto__", "constructor"]) {
    const project = await new DesktopProjectRegistry(file).create(projectRequest(dir, requestId));
    assert.equal((await new DesktopProjectRegistry(file).create(projectRequest(dir, requestId))).id, project.id);
  }
  assert.equal((await new DesktopProjectRegistry(file).list()).length, 2);
});

test("deleting a project removes request mappings so the registry remains readable", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  const project = await registry.create(projectRequest(dir, "deleted-request"));
  await registry.deleteProject(project.id);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).createRequests, {});
  const reloaded = new DesktopProjectRegistry(file);
  assert.deepEqual(await reloaded.list(), []);
  assert.notEqual((await reloaded.create(projectRequest(dir, "deleted-request"))).id, project.id);
});

test("malformed request mappings fail visibly without replacing the registry", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  await new DesktopProjectRegistry(file).create(projectRequest(dir));
  const document = JSON.parse(readFileSync(file, "utf8"));
  for (const createRequests of [[], { request: "missing-project" }, { request: 1 }]) {
    const original = JSON.stringify({ ...document, createRequests });
    writeFileSync(file, original);
    await assert.rejects(new DesktopProjectRegistry(file).list(), /request|project/i);
    assert.equal(readFileSync(file, "utf8"), original);
  }
});

test("create rejects duplicate roots, unknown primary roots, and empty roots", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  await assert.rejects(
    registry.create({
      requestId: "req-2",
      name: "Dup",
      roots: [
        { id: "a", path: dir },
        { id: "b", path: dir },
      ],
      primaryRootId: "a",
    }),
    /duplicate/i,
  );
  await assert.rejects(
    registry.create({ requestId: "req-3", name: "Bad", roots: [{ id: "a", path: dir }], primaryRootId: "nope" }),
    /primary/i,
  );
  await assert.rejects(registry.create({ requestId: "req-4", name: "Empty", roots: [], primaryRootId: "" }), /root/i);
});

test("validateRoots canonicalizes and reports missing directories without throwing", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const missing = path.join(dir, "does-not-exist");
  const results = await registry.validateRoots([dir, missing]);
  assert.equal(results.length, 2);
  assert.ok(results[0].canonicalPath);
  assert.equal(results[0].error, undefined);
  assert.ok(results[1].error);
  assert.equal(results[1].canonicalPath, undefined);
});

test("bindSession stores the snapshot; binding the same session again replaces it", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const project = await registry.create({
    requestId: "req-5",
    name: "Bound",
    roots: [{ id: "p", path: dir }],
    primaryRootId: "p",
  });
  await registry.bindSession("session-1", project.id, {
    cwd: dir,
    roots: project.roots,
    primaryRootId: project.primaryRootId,
  });
  const binding = await registry.bindingFor("session-1");
  assert.equal(binding?.projectId, project.id);
  assert.deepEqual(
    binding?.context.roots.map((root) => root.id),
    ["p"],
  );

  const other = await registry.create({
    requestId: "req-6",
    name: "Other",
    roots: [{ id: "q", path: path.join(dir, "second") }],
    primaryRootId: "q",
  });
  await registry.bindSession("session-1", other.id, {
    cwd: path.join(dir, "second"),
    roots: other.roots,
    primaryRootId: other.primaryRootId,
  });
  const replaced = await registry.bindingFor("session-1");
  assert.equal(replaced?.projectId, other.id);
  const list = await registry.list();
  assert.equal(list.length, 2);
});

test("bindingFor resolves unknown, deleted sessions, and deleted projects without inventing membership", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  assert.equal(await registry.bindingFor("missing-session"), null);

  const project = await registry.create({
    requestId: "req-7",
    name: "Gone",
    roots: [{ id: "p", path: dir }],
    primaryRootId: "p",
  });
  await registry.bindSession("session-2", project.id, {
    cwd: dir,
    roots: project.roots,
    primaryRootId: project.primaryRootId,
  });
  await registry.deleteProject(project.id);
  // A deleted project keeps the session's stored snapshot visible but the
  // binding no longer projects live membership.
  const binding = await registry.bindingFor("session-2");
  assert.equal(binding, null);
  assert.equal((await registry.list()).length, 0);
});

test("deleteProject removes its sessions' bindings and persists across reload", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  const a = await registry.create({
    requestId: "req-8",
    name: "A",
    roots: [{ id: "a-root", path: path.join(dir, "a") }],
    primaryRootId: "a-root",
  });
  const b = await registry.create({
    requestId: "req-9",
    name: "B",
    roots: [{ id: "b-root", path: path.join(dir, "b") }],
    primaryRootId: "b-root",
  });
  await registry.bindSession("s-a", a.id, { cwd: a.roots[0].path, roots: a.roots, primaryRootId: a.primaryRootId });
  await registry.bindSession("s-b", b.id, { cwd: b.roots[0].path, roots: b.roots, primaryRootId: b.primaryRootId });

  await registry.deleteProject(a.id);
  const reloaded = new DesktopProjectRegistry(file);
  assert.equal(await reloaded.bindingFor("s-a"), null);
  assert.notEqual(await reloaded.bindingFor("s-b"), null);
  assert.deepEqual(
    (await reloaded.list()).map((project) => project.id),
    [b.id],
  );
});

test("migrateLegacyGroups reuses stored mappings and does not duplicate projects on rerun", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  const first = await registry.migrateLegacyGroups([
    { legacyKey: path.join(dir, "old-one"), name: "old-one", rootPath: path.join(dir, "old-one") },
  ]);
  assert.equal(first.length, 1);
  assert.equal(first[0].name, "old-one");
  assert.equal(first[0].roots.length, 1);

  const rerun = await registry.migrateLegacyGroups([
    { legacyKey: path.join(dir, "old-one"), name: "old-one", rootPath: path.join(dir, "old-one") },
    { legacyKey: path.join(dir, "old-one"), name: "renamed-later", rootPath: path.join(dir, "old-one") },
  ]);
  assert.equal(rerun.length, 1);
  assert.equal(rerun[0].id, first[0].id, "migration mapping is stable across reruns");
  assert.equal(rerun[0].name, "old-one", "rerun does not rename existing projects");
  const list = await registry.list();
  assert.equal(list.length, 1);
});

test("a corrupted registry file is surfaced, not silently reset, on strict read", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  await registry.create({
    requestId: "req-10",
    name: "Keeper",
    roots: [{ id: "k", path: dir }],
    primaryRootId: "k",
  });
  // A fresh instance must surface corruption on every read instead of silently
  // resetting to an empty document.
  writeFileSync(file, "{ not json", "utf8");
  await assert.rejects(new DesktopProjectRegistry(file).list(), /registry/);
  await assert.rejects(
    new DesktopProjectRegistry(file).create({
      requestId: "req-11",
      name: "AfterCorruption",
      roots: [{ id: "k2", path: dir }],
      primaryRootId: "k2",
    }),
    /registry/,
  );
});

test("remote roots are stored verbatim and keyed by host, not by local path", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const remote = { id: "remote", path: "D:\\builds\\svc", hostId: "host-b" };
  const created = await registry.create({
    requestId: "remote-root",
    name: "Mixed",
    roots: [{ id: "local", path: dir }, remote],
    primaryRootId: "local",
  });
  assert.deepEqual(created.roots, [{ id: "local", path: realpathSync(dir) }, remote]);

  // The same absolute path on two different hosts is two different folders.
  const alias = await registry.create({
    requestId: "alias",
    name: "Alias",
    roots: [
      { id: "a", path: dir },
      { id: "b", path: dir, hostId: "host-b" },
    ],
    primaryRootId: "a",
  });
  assert.equal(alias.roots.length, 2);

  // But twice on the same host is a duplicate.
  await assert.rejects(
    registry.create({
      requestId: "dupe",
      name: "Dupe",
      roots: [
        { id: "c", path: dir },
        { id: "a", path: dir, hostId: "host-b" },
        { id: "b", path: dir, hostId: "host-b" },
      ],
      primaryRootId: "c",
    }),
    /Duplicate project root/,
  );
});

test("pure-remote projects can be created, while mixed projects require a local primary root", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const remoteOnly = await registry.create({
    requestId: "remote-only-create",
    name: "RemoteOnly",
    roots: [{ id: "r", path: "D:\\builds\\svc", hostId: "host-b" }],
    primaryRootId: "r",
  });
  assert.equal(remoteOnly.primaryRootId, "r");
  assert.equal(remoteOnly.shared, true);
  assert.deepEqual(remoteOnly.primaryRootByHost, { "host-b": "r" });

  await assert.rejects(
    registry.create({
      requestId: "mixed-remote-primary",
      name: "MixedRemotePrimary",
      roots: [
        { id: "l", path: dir },
        { id: "r", path: "D:\\builds\\svc", hostId: "host-b" },
      ],
      primaryRootId: "r",
    }),
    /primary project root must be a local folder/,
  );
});

test("a v1 document is read as local projects at revision 1 and rewritten as v3 on the next write", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const now = new Date().toISOString();
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      projects: [
        {
          id: "proj:legacy",
          name: "Legacy",
          roots: [{ id: "root", path: realpathSync(dir) }],
          primaryRootId: "root",
          createdAt: now,
          updatedAt: now,
        },
      ],
      bindings: {},
      createRequests: {},
    }),
    "utf8",
  );
  const registry = new DesktopProjectRegistry(file);
  const [project] = await registry.list();
  assert.equal(project.id, "proj:legacy");
  assert.equal(project.revision, 1);
  assert.equal(project.ownerHostId, undefined);
  // Reads alone do not rewrite the file: the upgrade is lazy.
  assert.equal(JSON.parse(readFileSync(file, "utf8")).version, 1);

  await registry.bindSession("s-1", "proj:legacy", {
    cwd: dir,
    roots: project.roots,
    primaryRootId: "root",
  });
  const rewritten = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(rewritten.version, 3);
  assert.equal(rewritten.projects[0].revision, 1);
});

test("locally created projects start at revision 1 with no owner", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const project = await registry.create(projectRequest(dir, "rev"));
  assert.equal(project.revision, 1);
  assert.equal(project.ownerHostId, undefined);
  // An invalid owner id is refused before anything is written.
  await assert.rejects(registry.create(projectRequest(dir, "bad-owner"), ""), /owner/i);
});

test("applyRemoteProject stores a replica and ignores stale or foreign definitions", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  const local = await registry.create(projectRequest(dir, "local"));
  const now = new Date().toISOString();
  const definition = {
    id: "proj:remote",
    name: "Remote",
    roots: [{ id: "root", path: path.join(dir, "remote-svc"), hostId: "host-b" }],
    primaryRootId: "root",
    shared: true,
    revision: 4,
    createdAt: now,
    updatedAt: now,
  };

  assert.deepEqual(await registry.applyRemoteProject("host-b", definition), { applied: true, revision: 4 });
  const replica = await registry.get("proj:remote");
  assert.equal(replica.ownerHostId, "host-b");
  assert.equal(replica.revision, 4);
  assert.deepEqual(
    (await registry.replicaProjects("host-b")).map((project) => project.id),
    ["proj:remote"],
  );
  assert.deepEqual(
    (await registry.ownedProjects("host-a")).map((project) => project.id),
    [local.id],
  );

  // The same revision (or an older one) never overwrites — that is the whole
  // conflict policy; there is no merge.
  assert.deepEqual(await registry.applyRemoteProject("host-b", { ...definition, name: "renamed" }), {
    applied: false,
    revision: 4,
    reason: "stale",
  });
  assert.equal((await registry.get("proj:remote")).name, "Remote");
  assert.equal((await registry.applyRemoteProject("host-b", { ...definition, revision: 6 })).applied, true);
  assert.equal((await registry.get("proj:remote")).revision, 6);

  // A peer can never take over a project this machine owns.
  const takeover = { ...definition, id: local.id, revision: 99 };
  assert.deepEqual(await registry.applyRemoteProject("host-b", takeover), {
    applied: false,
    revision: 1,
    reason: "owned-elsewhere",
  });
  assert.equal((await registry.get(local.id)).ownerHostId, undefined);

  // Replica roots must point at a host; a local-only definition is refused.
  await assert.rejects(
    registry.applyRemoteProject("host-b", { ...definition, id: "proj:bad", roots: [{ id: "r", path: dir }] }),
    /another host/,
  );

  // Replicas survive a reload, so "paired host restarted" does not lose them.
  const reloaded = new DesktopProjectRegistry(file);
  assert.equal((await reloaded.get("proj:remote")).ownerHostId, "host-b");
});

test("a project with a remote root is automatically shared and records per-host primaries", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const project = await registry.create({
    requestId: "multi-create",
    name: "Multi",
    roots: [
      { id: "fe", path: dir, label: "frontend", role: "frontend" },
      { id: "be", path: path.join(dir, "service"), hostId: "host-b", label: "backend", role: "backend" },
    ],
    primaryRootId: "fe",
  });
  assert.equal(project.shared, true, "remote folders force sharing so the other half is reachable");
  assert.deepEqual(project.primaryRootByHost, { "host-b": "be" });
  assert.deepEqual(
    project.roots.map((root) => ({ id: root.id, hostId: root.hostId, label: root.label, role: root.role })),
    [
      { id: "fe", hostId: undefined, label: "frontend", role: "frontend" },
      { id: "be", hostId: "host-b", label: "backend", role: "backend" },
    ],
  );
});

test("a replica localizes its own root and selects that host's primary", async (t) => {
  const dir = temporaryRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const now = new Date().toISOString();
  const definition = {
    id: "proj:multi",
    name: "Multi",
    roots: [
      { id: "fe", path: path.join(dir, "frontend"), hostId: "host-a", role: "frontend" },
      { id: "be", path: path.join(dir, "backend"), hostId: "host-b", role: "backend" },
    ],
    primaryRootId: "fe",
    primaryRootByHost: { "host-b": "be" },
    shared: true,
    revision: 2,
    createdAt: now,
    updatedAt: now,
  };
  await registry.applyRemoteProject("host-a", definition, "host-b");
  const replica = await registry.get("proj:multi");
  assert.equal(replica.ownerHostId, "host-a");
  assert.equal(replica.primaryRootId, "be", "the member host runs sessions in its own primary");
  assert.deepEqual(
    replica.roots.map((root) => ({ id: root.id, hostId: root.hostId, role: root.role })),
    [
      { id: "fe", hostId: "host-a", role: "frontend" },
      { id: "be", hostId: undefined, role: "backend" },
    ],
  );
  assert.deepEqual(replica.primaryRootByHost, { "host-b": "be" });

  // A replica with no local root remains visible but cannot provide a session cwd.
  await registry.applyRemoteProject("host-c", {
    ...definition,
    id: "proj:elsewhere",
    roots: definition.roots.map((root) => ({ ...root, hostId: "host-c" })),
  });
  const elsewhere = await registry.get("proj:elsewhere");
  assert.equal(elsewhere.primaryRootId, "fe");
  assert.ok(elsewhere.roots.every((root) => root.hostId !== undefined));
});

test("removeRemoteProject drops only that owner's replica and its bindings", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  const now = new Date().toISOString();
  const definition = {
    id: "proj:gone",
    name: "Gone",
    roots: [{ id: "root", path: path.join(dir, "gone-svc"), hostId: "host-b" }],
    primaryRootId: "root",
    shared: true,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  await registry.applyRemoteProject("host-b", definition);
  await registry.bindSession("s-remote", "proj:gone", {
    cwd: path.join(dir, "gone-svc"),
    roots: definition.roots,
    primaryRootId: "root",
  });

  // Another host cannot delete this replica.
  assert.equal(await registry.removeRemoteProject("host-c", "proj:gone"), false);
  assert.equal((await registry.get("proj:gone")) !== null, true);
  assert.equal(await registry.removeRemoteProject("host-b", "proj:gone"), true);
  assert.equal(await registry.get("proj:gone"), null);
  assert.equal(await registry.bindingFor("s-remote"), null);
  const reloaded = new DesktopProjectRegistry(file);
  assert.equal(await reloaded.get("proj:gone"), null);
});

test("peer-equal deletion tombstones shared projects, guards private ones, and blocks resurrection", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  mkdirSync(path.join(dir, "shared"));
  mkdirSync(path.join(dir, "priv"));

  const shared = await registry.create({
    requestId: "shared-1",
    name: "Shared",
    roots: [{ id: "s", path: path.join(dir, "shared") }],
    primaryRootId: "s",
    shared: true,
  });
  const priv = await registry.create({
    requestId: "priv-1",
    name: "Private",
    roots: [{ id: "p", path: path.join(dir, "priv") }],
    primaryRootId: "p",
  });
  await registry.bindSession("sess-shared", shared.id, {
    cwd: shared.roots[0].path,
    roots: shared.roots,
    primaryRootId: "s",
  });

  // Peers cannot delete local private projects, even via tombstones.
  assert.deepEqual(await registry.deleteFromPeer("host-b", priv.id), { removed: false, sessionIds: [] });
  assert.deepEqual(await registry.applyTombstones("host-b", [priv.id]), []);
  assert.notEqual(await registry.get(priv.id), null);

  // Any peer can delete a shared local project and collect its bound sessions.
  const peerDelete = await registry.deleteFromPeer("host-b", shared.id);
  assert.deepEqual(peerDelete, { removed: true, sessionIds: ["sess-shared"] });
  assert.equal(await registry.get(shared.id), null);
  assert.equal(await registry.bindingFor("sess-shared"), null);

  // Tombstone persists across reload and rejects later upsert attempts.
  const reloaded = new DesktopProjectRegistry(file);
  assert.deepEqual(await reloaded.deletedProjectIds(), [shared.id]);
  const resurrected = await reloaded.applyRemoteProject("host-b", {
    ...shared,
    roots: [{ id: "s", path: path.join(dir, "shared"), hostId: "host-b" }],
    ownerHostId: "host-b",
    revision: 99,
  });
  assert.deepEqual(resurrected, { applied: false, revision: 0, reason: "deleted" });
});

test("update supports peer-equal edits, enforces local-root retention, upgrades pure-remote replicas, and prevents peer root clobbering", async (t) => {
  const dir = temporaryRoot(t);
  const file = path.join(dir, "projects.json");
  const registry = new DesktopProjectRegistry(file);
  mkdirSync(path.join(dir, "extra"), { recursive: true });

  const localProj = await registry.create({
    requestId: "upd-local",
    name: "Initial",
    roots: [{ id: "r-a", path: path.join(dir, "a") }],
    primaryRootId: "r-a",
    shared: true,
  });

  // Cannot drop the last local folder when the project already had local folders.
  await assert.rejects(
    registry.update(
      {
        projectId: localProj.id,
        name: "NoLocal",
        localRoots: [],
        addedRemoteRoots: [{ id: "r-remote", path: "C:\\srv", hostId: "host-b" }],
        shared: true,
      },
      "host-a",
    ),
    /Keep at least one|at least one local folder/i,
  );

  // Unshare local-only shared project -> unshared = true.
  const unsharedLocal = await registry.update(
    {
      projectId: localProj.id,
      name: "NowPrivate",
      localRoots: [{ id: "r-a", path: path.join(dir, "a") }],
      localPrimaryRootId: "r-a",
      shared: false,
    },
    "host-a",
  );
  assert.equal(unsharedLocal.unshared, true);
  assert.equal(unsharedLocal.project.shared, false);

  // Add another local folder and a remote folder -> multi-machine project stays shared.
  const expanded = await registry.update(
    {
      projectId: localProj.id,
      name: "Renamed",
      localRoots: [
        { id: "r-a", path: path.join(dir, "a") },
        { id: "r-b", path: path.join(dir, "b"), role: "backend" },
      ],
      localPrimaryRootId: "r-b",
      addedRemoteRoots: [{ id: "r-srv", path: "C:\\srv", hostId: "host-b", role: "shared" }],
      shared: false,
    },
    "host-a",
  );
  assert.equal(expanded.unshared, false);
  assert.equal(expanded.project.shared, true);
  assert.equal(expanded.project.name, "Renamed");
  assert.equal(expanded.project.primaryRootId, "r-b");
  assert.equal(expanded.project.metaRevision, 3);

  // Pure-remote replica -> append local folder on host-a, then accept concurrent host-b root edit without losing host-a folder or newer name.
  await registry.applyRemoteProject("host-b", {
    id: "proj:remote-upg",
    name: "RemoteOrig",
    roots: [{ id: "rb-1", path: "C:\\srv", hostId: "host-b", role: "backend" }],
    primaryRootId: "rb-1",
    shared: true,
    ownerHostId: "host-b",
    revision: 1,
    metaRevision: 1,
    metaUpdatedByHostId: "host-b",
    rootsRevisionByHost: { "host-b": 1 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const upgraded = await registry.update(
    {
      projectId: "proj:remote-upg",
      name: "UpgradedOnA",
      localRoots: [{ id: "ra-1", path: path.join(dir, "frontend"), role: "frontend" }],
      localPrimaryRootId: "ra-1",
    },
    "host-a",
  );
  assert.equal(upgraded.project.name, "UpgradedOnA");
  assert.equal(upgraded.project.metaRevision, 2);
  assert.equal(upgraded.project.rootsRevisionByHost["host-a"], 2);
  assert.equal(upgraded.project.rootsRevisionByHost["host-b"], 1);

  // Peer host-b sends an update with older metaRevision=1, newer rootsRevisionByHost["host-b"]=2.
  const merged = await registry.applyRemoteProject("host-b", {
    id: "proj:remote-upg",
    name: "RemoteStaleName",
    roots: [
      { id: "rb-1", path: "C:\\srv-v2", hostId: "host-b", role: "backend" },
      { id: "rb-2", path: "C:\\api", hostId: "host-b" },
    ],
    primaryRootId: "rb-1",
    shared: true,
    ownerHostId: "host-b",
    revision: 2,
    metaRevision: 1,
    metaUpdatedByHostId: "host-b",
    rootsRevisionByHost: { "host-b": 2 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  assert.equal(merged.applied, true);
  const afterMerge = await registry.get("proj:remote-upg");
  assert.equal(afterMerge.name, "UpgradedOnA", "newer local metadata wins over older peer metaRevision");
  assert.deepEqual(
    afterMerge.roots.map((entry) => ({ path: entry.path, hostId: entry.hostId })),
    [
      { path: path.join(dir, "frontend"), hostId: undefined },
      { path: "C:\\srv-v2", hostId: "host-b" },
      { path: "C:\\api", hostId: "host-b" },
    ],
  );
  assert.equal(afterMerge.primaryRootId, "ra-1", "local primary selection is preserved");

  // Non-creator peer-equal edit pushed back by host-b while carrying original ownerHostId="host-a" must merge cleanly.
  const replicaEcho = await registry.applyRemoteProject(
    "host-b",
    {
      id: expanded.project.id,
      name: "PeerRenamedByB",
      roots: [
        { id: "r-a", path: path.join(dir, "a"), hostId: "host-a" },
        { id: "rb-peer", path: "C:\\peer-b-dir", hostId: "host-b", role: "frontend" },
      ],
      primaryRootId: "rb-peer",
      shared: true,
      ownerHostId: "host-a",
      revision: 9,
      metaRevision: 9,
      metaUpdatedByHostId: "host-b",
      rootsRevisionByHost: { "host-a": 1, "host-b": 5 },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    "host-a",
  );
  assert.equal(replicaEcho.applied, true);
  const afterEcho = await registry.get(expanded.project.id);
  assert.equal(afterEcho.name, "PeerRenamedByB");
  assert.ok(afterEcho.roots.some((r) => r.hostId === "host-b" && r.path === "C:\\peer-b-dir"));
  assert.ok(afterEcho.roots.some((r) => r.hostId === undefined && r.path === path.join(dir, "b")));
});
