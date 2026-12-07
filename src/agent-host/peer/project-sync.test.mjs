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

  const deleted = await sync.extras["peer.project.delete"]("host-c", { projectId: "proj:remote" });
  assert.equal(deleted.removed, false, "a different sender cannot delete the replica");
  assert.equal((await sync.extras["peer.project.delete"]("host-b", { projectId: "proj:remote" })).removed, true);
  assert.equal(await registry.get("proj:remote"), null);
  assert.deepEqual(changed, ["proj:remote", "proj:remote"]);

  await assert.rejects(sync.extras["peer.project.upsert"]("host-b", {}), /project definition is required/);
  await assert.rejects(sync.extras["peer.project.delete"]("host-b", { projectId: "" }), /projectId is required/);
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
