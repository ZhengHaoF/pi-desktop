import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const {
  projectSnapshot,
  rebuildProjectSnapshot,
  projectBindingForCreation,
  getProjectRegistry,
  inheritSessionProject,
  projectExecutionForSession,
  projectSessionProjection,
  ensureRemoteWorkspaceDirectory,
} = await importTestBundle("src/agent-host/projects", {
  packages: "external",
  stdin: {
    contents: 'export * from "./projects.ts";',
    resolveDir: import.meta.dirname,
    sourcefile: "projects-test-entry.ts",
    loader: "ts",
  },
});
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-project-service-"));
  const old = process.env.PI_DESKTOP_USER_DATA;
  process.env.PI_DESKTOP_USER_DATA = path.join(dir, "data");
  t.after(() => {
    if (old === undefined) delete process.env.PI_DESKTOP_USER_DATA;
    else process.env.PI_DESKTOP_USER_DATA = old;
    rmSync(dir, { recursive: true, force: true });
  });
  const main = path.join(dir, "main"),
    extra = path.join(dir, "extra");
  mkdirSync(main);
  mkdirSync(extra);
  const project = {
    id: "project",
    name: "Project",
    primaryRootId: "main",
    roots: [
      { id: "main", path: main },
      { id: "extra", path: extra },
    ],
  };
  return { dir, main, extra, project };
}
test("snapshot validation rejects a missing additional root", (t) => {
  const { project, extra } = fixture(t);
  rmSync(extra, { recursive: true });
  assert.throws(() => projectSnapshot(project), /directory unavailable/);
});
test("ordinary fork persists the exact source snapshot before resolving and exposes it in projections", async (t) => {
  const { project } = fixture(t);
  const registry = getProjectRegistry();
  assert.equal(registry, getProjectRegistry());
  const created = await registry.create({ ...project, requestId: "create" });
  const context = projectSnapshot(created);
  await registry.bindSession("source", created.id, context);
  await inheritSessionProject("source", "fork");
  assert.deepEqual(await registry.bindingFor("fork"), { projectId: created.id, context });
  assert.deepEqual(await projectSessionProjection("fork"), { projectId: created.id, projectContext: context });
  assert.equal(await projectExecutionForSession("legacy", context.cwd), undefined);
  await assert.rejects(projectExecutionForSession("fork", path.dirname(context.cwd)), /does not match/);
});
test("a remote root is kept verbatim, never validated against this disk", (t) => {
  const { main, project } = fixture(t);
  const remote = { id: "remote", path: "D:\\builds\\svc", hostId: "host-b" };
  project.roots.push(remote);
  const snapshot = projectSnapshot(project);
  assert.deepEqual(snapshot.roots.at(-1), remote);
  assert.equal(snapshot.cwd, main);
});

test("a replica prefers its own local primary and provisions an anchor cwd for a pure-remote replica", async (t) => {
  const { dir, main, project } = fixture(t);
  const remote = { id: "remote", path: path.join(dir, "elsewhere"), hostId: "host-b" };
  project.roots.push(remote);
  // A stored replica still points at the owner's primary: this host falls back
  // to its first local folder instead of refusing to start a session.
  project.primaryRootId = "remote";
  const snapshot = projectSnapshot(project);
  assert.equal(snapshot.primaryRootId, "main");
  assert.equal(snapshot.cwd, main);

  // Pure-remote replica: provisions a local empty anchor directory so models
  // and sessions can run locally while tools route to the remote host.
  const noLocal = { ...project, id: "proj:remote-only", roots: [remote], primaryRootId: "remote" };
  const remoteSnapshot = projectSnapshot(noLocal);
  assert.equal(remoteSnapshot.primaryRootId, "remote");
  assert.equal(remoteSnapshot.cwd, ensureRemoteWorkspaceDirectory("proj:remote-only"));
  assert.deepEqual(remoteSnapshot.roots, [remote]);

  const registry = getProjectRegistry();
  await registry.applyRemoteProject("host-b", {
    id: "proj:remote-only",
    name: "Remote Only",
    roots: [remote],
    primaryRootId: "remote",
    shared: true,
    ownerHostId: "host-b",
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const remoteBinding = await projectBindingForCreation("proj:remote-only", remoteSnapshot.cwd);
  assert.equal(remoteBinding.context.cwd, remoteSnapshot.cwd);
  await assert.rejects(projectBindingForCreation("proj:remote-only", main), /outside the project folders/);
  await assert.rejects(rebuildProjectSnapshot(remoteSnapshot, main), /cannot be forked to a local folder/);

  // A local cwd outside the local root set is rejected even though a remote
  // root happens to share the directory prefix.
  project.primaryRootId = "main";
  const created = await registry.create({ ...project, requestId: "remote-cwd" });
  const context = projectSnapshot(created);
  await registry.bindSession("s", created.id, context);
  await assert.rejects(projectExecutionForSession("s", path.dirname(main)), /does not match/);
});

test("worktree rebuild maps same-repository folders and preserves additional roots", async (t) => {
  const { dir, main, extra, project } = fixture(t);
  const git = (...args) => execFileSync("git", ["-C", main, ...args], { stdio: "pipe" });
  git("init");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "initial");
  const worktree = path.join(dir, "worktree");
  git("worktree", "add", "--detach", worktree);
  mkdirSync(path.join(main, "sub"));
  mkdirSync(path.join(worktree, "sub"));
  project.roots.push({ id: "sub", path: path.join(main, "sub") });
  const original = projectSnapshot(project);
  const rebuilt = await rebuildProjectSnapshot(original, worktree);
  assert.equal(rebuilt.cwd, worktree);
  assert.deepEqual(rebuilt.roots, [
    { id: "main", path: worktree },
    { id: "extra", path: extra },
    { id: "sub", path: path.join(worktree, "sub") },
  ]);
  assert.equal(original.cwd, main);
});
