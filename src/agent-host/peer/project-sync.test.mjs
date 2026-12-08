/**
 * Project definition sync tests: wire serialization, owner-only publishing, the
 * three `peer.project.*` extras and reconcile (push → pull → prune). A fake
 * transport keeps the tests free of the relay and of real peers.
 */
import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const { DesktopProjectRegistry, createProjectSync, serializeProject } = await importTestBundle(
  "src/agent-host/peer/project-sync",
  {
    packages: "external",
    stdin: {
      contents:
        'export { createProjectSync, serializeProject } from "./peer/project-sync.ts";\n' +
        'export { DesktopProjectRegistry } from "./project-registry.ts";',
      resolveDir: path.resolve(import.meta.dirname, ".."),
      sourcefile: "project-sync-test-entry.ts",
      loader: "ts",
    },
  },
);

function tempRoot(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-project-sync-"));
  mkdirSync(path.join(dir, "local"), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Transport double: records calls, answers from `answers`. */
function makeTransport(answers = {}) {
  const calls = [];
  return {
    calls,
    async request(hostId, method, params) {
      calls.push({ hostId, method, params });
      const key = `${hostId}:${method}`;
      const answer = answers[key];
      if (typeof answer === "function") return answer(params, calls);
      if (answer) return { ok: true, result: answer };
      return { ok: true, result: method === "peer.project.list" ? { projects: [] } : { applied: true, revision: 1 } };
    },
  };
}

function definition(overrides = {}) {
  return {
    id: "proj:remote",
    name: "Remote",
    roots: [{ id: "root", path: "/srv/app", hostId: "host-b" }],
    primaryRootId: "root",
    shared: true,
    revision: 3,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("serializeProject marks local roots with the host that owns them", () => {
  const dir = "/work/project";
  const wire = serializeProject(
    {
      id: "proj:a",
      name: "Mixed",
      roots: [
        { id: "local", path: dir },
        { id: "far", path: "/srv/build", hostId: "host-c" },
      ],
      primaryRootId: "local",
      revision: 2,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    "host-a",
  );
  assert.deepEqual(wire.roots, [
    { id: "local", path: dir, hostId: "host-a" },
    { id: "far", path: "/srv/build", hostId: "host-c" },
  ]);
  assert.equal(wire.revision, 2);
  assert.equal(wire.shared, true, "a project with a remote folder keeps its pre-M4 sharing meaning");
  assert.equal(wire.ownerHostId, undefined);
});

test("serializeProject carries roles, labels and per-host primaries across the wire", () => {
  const wire = serializeProject(
    {
      id: "proj:multi",
      name: "Multi",
      roots: [
        { id: "fe", path: "/work/frontend", label: "frontend", role: "frontend" },
        { id: "be", path: "/srv/backend", hostId: "host-b", label: "backend", role: "backend" },
      ],
      primaryRootId: "fe",
      primaryRootByHost: { "host-b": "be" },
      shared: true,
      revision: 4,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    "host-a",
  );
  assert.deepEqual(wire.roots, [
    { id: "fe", path: "/work/frontend", hostId: "host-a", label: "frontend", role: "frontend" },
    { id: "be", path: "/srv/backend", hostId: "host-b", label: "backend", role: "backend" },
  ]);
  assert.deepEqual(wire.primaryRootByHost, { "host-b": "be" });
});

test("peer.project.roots offers only folders already authorized for peers", async (t) => {
  const dir = tempRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const sharedRoot = path.join(dir, "local");
  await registry.create({
    requestId: "shared-root",
    name: "Shared",
    roots: [{ id: "r", path: sharedRoot }],
    primaryRootId: "r",
    shared: true,
  });
  const extra = path.join(dir, "extra");
  mkdirSync(extra);
  const sync = createProjectSync({
    registry,
    selfHostId: () => "host-b",
    hosts: () => ["host-a"],
    localRoots: () => [extra, extra],
    request: makeTransport().request,
  });
  const result = await sync.extras["peer.project.roots"]("host-a", {});
  assert.equal(result.hostId, "host-b");
  assert.deepEqual(
    result.roots.map((root) => root.path).sort(),
    [path.normalize(sharedRoot), path.normalize(extra)].sort(),
  );
});

test("publish pushes local definitions to every peer and never republishes a replica", async (t) => {
  const dir = tempRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const transport = makeTransport();
  const sync = createProjectSync({
    registry,
    selfHostId: () => "host-a",
    hosts: () => ["host-b", "host-c"],
    request: transport.request,
  });
  mkdirSync(path.join(dir, "proj"), { recursive: true });
  const local = await registry.create({
    requestId: "local",
    name: "Local",
    roots: [{ id: "r", path: path.join(dir, "proj") }],
    primaryRootId: "r",
    shared: true,
  });
  await sync.publish(local);
  assert.deepEqual(
    transport.calls.map((call) => `${call.hostId}:${call.method}`),
    ["host-b:peer.project.upsert", "host-c:peer.project.upsert"],
  );
  assert.deepEqual(transport.calls[0].params.project.roots, [{ id: "r", path: local.roots[0].path, hostId: "host-a" }]);

  transport.calls.length = 0;
  await sync.publish({ ...definition(), id: "proj:replica", ownerHostId: "host-b" });
  assert.deepEqual(transport.calls, [], "a replica's owner is the only publisher");

  // Private projects stay on this machine even though their owner is local.
  transport.calls.length = 0;
  const privateProject = await registry.create({
    requestId: "private",
    name: "Private",
    roots: [{ id: "r", path: path.join(dir, "proj") }],
    primaryRootId: "r",
  });
  await sync.publish(privateProject);
  assert.deepEqual(transport.calls, [], "private projects are never published");

  // Peer plane off: nothing is sent at all.
  const off = createProjectSync({ registry, selfHostId: () => "", hosts: () => [], request: transport.request });
  await off.publish(local);
  assert.deepEqual(transport.calls, []);
});

test("peer.project.* extras apply, list and delete across the owner boundary", async (t) => {
  const dir = tempRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  const changed = [];
  const sync = createProjectSync({
    registry,
    selfHostId: () => "host-a",
    hosts: () => ["host-b"],
    request: async () => ({ ok: true, result: {} }),
    onChange: (ids) => changed.push(...ids),
  });

  const upserted = await sync.extras["peer.project.upsert"]("host-b", { project: definition() });
  assert.deepEqual(upserted, { hostId: "host-a", applied: true, revision: 3 });
  assert.deepEqual(changed, ["proj:remote"]);
  // Equal revision is ignored rather than merged.
  assert.deepEqual(await sync.extras["peer.project.upsert"]("host-b", { project: definition() }), {
    hostId: "host-a",
    applied: false,
    revision: 3,
    reason: "stale",
  });
  assert.deepEqual(changed, ["proj:remote"]);

  const listed = await sync.extras["peer.project.list"]("host-b", {});
  assert.equal(listed.hostId, "host-a");
  assert.deepEqual(listed.projects, [], "replicas are not owned here");

  // Peer-equal deletion: any paired peer can delete a shared project/replica
  // and trigger remote session cleanup, while private projects stay protected.
  const remoteDeleted = [];
  const equalSync = createProjectSync({
    registry,
    selfHostId: () => "host-a",
    hosts: () => ["host-b", "host-c"],
    request: async () => ({ ok: true, result: {} }),
    onChange: (ids) => changed.push(...ids),
    onRemoteDeleted: (entries) => {
      remoteDeleted.push(...entries);
    },
  });
  await registry.bindSession("sess-r1", "proj:remote", {
    cwd: "D:\\work\\svc",
    roots: definition().roots,
    primaryRootId: "root",
  });
  const deleted = await equalSync.extras["peer.project.delete"]("host-c", { projectId: "proj:remote" });
  assert.equal(deleted.removed, true, "any paired peer may delete a shared/replica project");
  assert.equal(await registry.get("proj:remote"), null);
  assert.deepEqual(remoteDeleted, [{ projectId: "proj:remote", sessionIds: ["sess-r1"] }]);
  assert.deepEqual(changed, ["proj:remote", "proj:remote"]);

  // Private local projects cannot be deleted by a peer.
  mkdirSync(path.join(dir, "priv-local"), { recursive: true });
  const priv = await registry.create({
    requestId: "priv-local",
    name: "Private",
    roots: [{ id: "r", path: path.join(dir, "priv-local") }],
    primaryRootId: "r",
  });
  assert.equal((await equalSync.extras["peer.project.delete"]("host-b", { projectId: priv.id })).removed, false);
  assert.notEqual(await registry.get(priv.id), null);

  await assert.rejects(sync.extras["peer.project.upsert"]("host-b", {}), /project definition is required/);
  await assert.rejects(sync.extras["peer.project.delete"]("host-b", { projectId: "" }), /projectId is required/);
});

test("remove broadcasts deletion to peers and reconcile applies tombstones before pushing", async (t) => {
  const dir = tempRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  mkdirSync(path.join(dir, "shared-a"), { recursive: true });
  mkdirSync(path.join(dir, "shared-b"), { recursive: true });
  const deletedOnA = await registry.create({
    requestId: "shared-a",
    name: "Shared A",
    roots: [{ id: "r", path: path.join(dir, "shared-a") }],
    primaryRootId: "r",
    shared: true,
  });
  const deletedWhileOffline = await registry.create({
    requestId: "shared-b",
    name: "Shared B",
    roots: [{ id: "r", path: path.join(dir, "shared-b") }],
    primaryRootId: "r",
    shared: true,
  });
  await registry.bindSession("sess-b", deletedWhileOffline.id, {
    cwd: deletedWhileOffline.roots[0].path,
    roots: deletedWhileOffline.roots,
    primaryRootId: "r",
  });

  await registry.deleteProject(deletedOnA.id);
  const transport = makeTransport({
    "host-b:peer.project.list": {
      projects: [
        {
          ...deletedWhileOffline,
          roots: [{ id: "r", path: deletedWhileOffline.roots[0].path, hostId: "host-b" }],
          ownerHostId: "host-b",
        },
      ],
      deletedIds: [deletedWhileOffline.id],
    },
  });
  const remoteDeleted = [];
  const sync = createProjectSync({
    registry,
    selfHostId: () => "host-a",
    hosts: () => ["host-b"],
    request: transport.request,
    onRemoteDeleted: (entries) => {
      remoteDeleted.push(...entries);
    },
  });

  await sync.remove(deletedOnA);
  assert.equal(transport.calls.at(-1).method, "peer.project.delete");
  assert.equal(transport.calls.at(-1).params.projectId, deletedOnA.id);

  // peer.project.list exposes deletedOnA tombstone; reconcile pulls deletedWhileOffline
  // tombstone before pushing, deletes Shared B + sess-b, and never re-applies Shared B.
  const listed = await sync.extras["peer.project.list"]("host-b", {});
  assert.ok(listed.deletedIds.includes(deletedOnA.id));

  transport.calls.length = 0;
  const reconciled = await sync.reconcile();
  assert.equal(reconciled.pruned, 1);
  assert.equal(reconciled.pushed, 0, "tombstoned project is deleted before push");
  assert.equal(await registry.get(deletedWhileOffline.id), null);
  assert.deepEqual(remoteDeleted, [{ projectId: deletedWhileOffline.id, sessionIds: ["sess-b"] }]);
});

test("reconcile pushes owned definitions, pulls each peer's list, applies new ones and prunes dropped ones", async (t) => {
  const dir = tempRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  mkdirSync(path.join(dir, "mine"), { recursive: true });
  await registry.create({
    requestId: "mine",
    name: "Mine",
    roots: [{ id: "r", path: path.join(dir, "mine") }],
    primaryRootId: "r",
    shared: true,
  });
  // A stale replica of host-b that host-b no longer lists.
  await registry.applyRemoteProject("host-b", definition({ id: "proj:stale", revision: 1 }));
  await registry.applyRemoteProject("host-b", definition({ id: "proj:keep", revision: 1 }));

  const transport = makeTransport({
    "host-b:peer.project.list": {
      projects: [definition({ id: "proj:keep", revision: 4 }), definition({ id: "proj:new" })],
    },
    "host-c:peer.project.list": { projects: [] },
  });
  const changed = [];
  const sync = createProjectSync({
    registry,
    selfHostId: () => "host-a",
    hosts: () => ["host-b", "host-c"],
    request: transport.request,
    onChange: (ids) => changed.push(...ids),
  });

  const result = await sync.reconcile();
  assert.equal(result.failed.length, 0);
  assert.equal(result.pushed, 2, "one owned project pushed to each host");
  assert.equal(result.applied, 2);
  assert.equal(result.pruned, 1);

  assert.equal(await registry.get("proj:stale"), null);
  assert.equal((await registry.get("proj:keep")).revision, 4);
  assert.equal((await registry.get("proj:new")).ownerHostId, "host-b");
  assert.deepEqual(changed.sort(), ["proj:keep", "proj:new", "proj:stale"].sort());

  // Transport failures are reported per host and never abort the other hosts.
  const failing = createProjectSync({
    registry,
    selfHostId: () => "host-a",
    hosts: () => ["host-b", "host-c"],
    request: async (hostId) => {
      if (hostId === "host-b") throw new Error("relay down");
      return { ok: true, result: { projects: [] } };
    },
  });
  const failedRun = await failing.reconcile();
  assert.deepEqual(
    failedRun.failed.map((entry) => entry.hostId),
    ["host-b"],
  );

  // Not configured: reconcile is a no-op.
  const off = createProjectSync({
    registry,
    selfHostId: () => "",
    hosts: () => [],
    request: async () => ({ ok: true }),
  });
  assert.deepEqual(await off.reconcile(), { pushed: 0, applied: 0, pruned: 0, failed: [] });
});

test("publishUpdate, unshare (without tombstone), and peer.project.list support peer-equal edits", async (t) => {
  const dir = tempRoot(t);
  const registry = new DesktopProjectRegistry(path.join(dir, "projects.json"));
  mkdirSync(path.join(dir, "extra"), { recursive: true });
  const localProject = await registry.create({
    requestId: "pub-upd",
    name: "Shared",
    roots: [{ id: "r", path: path.join(dir, "local") }],
    primaryRootId: "r",
    shared: true,
  });
  // Replica edited on host-a must appear in peer.project.list.
  await registry.applyRemoteProject("host-b", {
    id: "proj:replica-edit",
    name: "Replica",
    roots: [{ id: "rb", path: "C:\\srv", hostId: "host-b" }],
    primaryRootId: "rb",
    shared: true,
    ownerHostId: "host-b",
    revision: 1,
    metaRevision: 1,
    rootsRevisionByHost: { "host-b": 1 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  await registry.update(
    {
      projectId: "proj:replica-edit",
      name: "Replica+A",
      localRoots: [{ id: "ra", path: path.join(dir, "extra") }],
      localPrimaryRootId: "ra",
    },
    "host-a",
  );

  const listedReplica = await registry.get("proj:replica-edit");
  const transport = makeTransport({
    "host-b:peer.project.list": {
      projects: [
        {
          id: "proj:replica-edit",
          name: listedReplica.name,
          roots: [{ id: "rb", path: "C:\\srv", hostId: "host-b" }],
          primaryRootId: "rb",
          shared: true,
          ownerHostId: "host-b",
          revision: 1,
          metaRevision: 1,
          rootsRevisionByHost: { "host-b": 1 },
          createdAt: listedReplica.createdAt,
          updatedAt: listedReplica.updatedAt,
        },
      ],
    },
  });
  const sync = createProjectSync({
    registry,
    selfHostId: () => "host-a",
    hosts: () => ["host-b"],
    request: transport.request,
  });

  const listed = await sync.extras["peer.project.list"]("host-b", {});
  assert.ok(listed.projects.some((p) => p.id === localProject.id));
  assert.ok(
    listed.projects.some((p) => p.id === "proj:replica-edit" && p.roots.some((r) => r.hostId === "host-a")),
    "locally edited replica is exported to peers",
  );

  await sync.publishUpdate(localProject);
  assert.equal(transport.calls.at(-1).method, "peer.project.upsert");

  transport.calls.length = 0;
  const reconciled = await sync.reconcile();
  assert.equal(reconciled.pushed, 2, "reconcile pushes both owned projects and locally edited replicas");

  await sync.unshare(localProject);
  assert.equal(transport.calls.at(-1).method, "peer.project.delete");
  assert.equal(transport.calls.at(-1).params.reason, "unshared");

  // Incoming unshare removes replica WITHOUT tombstoning, allowing later re-share.
  await sync.extras["peer.project.delete"]("host-b", { projectId: "proj:replica-edit", reason: "unshared" });
  assert.equal(await registry.get("proj:replica-edit"), null);
  assert.equal((await registry.deletedProjectIds()).includes("proj:replica-edit"), false);
});
