/**
 * Git RPC routing: `git.status` / `git.diff` must forward hostId requests to
 * the peer plane and keep local paths on the local Git runtime. Also covers
 * getGitFileDiff's working-tree-vs-HEAD semantics (untracked, deleted, binary,
 * non-git) against a real temporary repository.
 */
import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const { createWorktreeHandlers, allowFileRoot, getGitFileDiff } = await importTestBundle(
  "src/agent-host/handlers/git-remote",
  {
    packages: "external",
    stdin: {
      contents:
        'export { createWorktreeHandlers } from "./worktrees.ts";\n' +
        'export { allowFileRoot } from "../file-access.ts";\n' +
        'export { getGitFileDiff } from "../../shared/worktree.ts";\n',
      resolveDir: import.meta.dirname,
      sourcefile: "git-remote-test-entry.ts",
      loader: "ts",
    },
  },
);

function makeRepo(t) {
  const base = mkdtempSync(path.join(tmpdir(), "pi-git-remote-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, "repo");
  const plain = path.join(base, "plain");
  mkdirSync(plain);
  const git = (args) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  execFileSync("git", ["init", "-q", repo], { encoding: "utf8" });
  git(["config", "user.email", "peer@test.local"]);
  git(["config", "user.name", "Peer Test"]);
  writeFileSync(path.join(repo, "tracked.txt"), "line one\n");
  git(["add", "tracked.txt"]);
  git(["commit", "-q", "-m", "init"]);
  return { base, repo, plain, git };
}

test("git.status/git.diff route hostId to the peer and keep local paths local", async (t) => {
  const { repo } = makeRepo(t);
  allowFileRoot(repo);
  writeFileSync(path.join(repo, "tracked.txt"), "line one\nline two\n");
  const calls = [];
  const handlers = createWorktreeHandlers(
    { activeWithinCwd: () => [] },
    {
      selfHostId: () => "host-a",
      async request(hostId, method, params) {
        calls.push({ hostId, method, params });
        if (method === "peer.git.status") {
          return {
            ok: true,
            result: {
              isGit: true,
              branch: "main",
              clean: false,
              staged: 0,
              modified: 1,
              untracked: 0,
              conflicted: 0,
              entries: [],
            },
          };
        }
        if (method === "peer.git.diff") {
          return {
            ok: true,
            result: { isGit: true, binary: false, oldContent: "a", newContent: "b", truncated: false },
          };
        }
        return { ok: false, error: { code: "PEER_UNSUPPORTED", message: "unsupported" } };
      },
    },
  );

  const status = await handlers.status({ path: "C:\\server", hostId: "host-b" });
  assert.equal(status.modified, 1);
  assert.deepEqual(calls.at(-1), { hostId: "host-b", method: "peer.git.status", params: { path: "C:\\server" } });

  const diff = await handlers.diff({ path: "C:\\server\\a.txt", hostId: "host-b" });
  assert.equal(diff.newContent, "b");
  assert.equal(calls.at(-1).method, "peer.git.diff");

  // Self hostId and absent hostId stay local (no peer call).
  const localStatus = await handlers.status({ path: repo, hostId: "host-a" });
  assert.equal(localStatus.isGit, true);
  assert.equal(localStatus.modified, 1);
  const localDiff = await handlers.diff({ path: path.join(repo, "tracked.txt") });
  assert.equal(localDiff.oldContent, "line one\n");
  assert.equal(localDiff.newContent, "line one\nline two\n");
  assert.equal(calls.length, 2);

  // Peer failures surface as errors, not silent empty results.
  const failing = createWorktreeHandlers(
    { activeWithinCwd: () => [] },
    {
      selfHostId: () => "host-a",
      async request() {
        return { ok: false, error: { code: "PEER_OUTSIDE_ROOT", message: "outside" } };
      },
    },
  );
  await assert.rejects(() => failing.status({ path: "C:\\elsewhere", hostId: "host-b" }), /outside/);
});

test("getGitFileDiff handles untracked, deleted, binary and non-git files", async (t) => {
  const { repo, plain, git } = makeRepo(t);
  const file = path.join(repo, "tracked.txt");

  // Untracked: empty old side.
  writeFileSync(path.join(repo, "fresh.txt"), "new\n");
  const fresh = await getGitFileDiff(repo, path.join(repo, "fresh.txt"));
  assert.equal(fresh.isGit, true);
  assert.equal(fresh.oldContent, "");
  assert.equal(fresh.newContent, "new\n");

  // Deleted: empty new side, HEAD content preserved.
  rmSync(file);
  const deleted = await getGitFileDiff(repo, file);
  assert.equal(deleted.oldContent, "line one\n");
  assert.equal(deleted.newContent, "");

  // Binary working-tree content: metadata only.
  writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0, 1, 2]));
  git(["add", "blob.bin"]);
  git(["commit", "-q", "-m", "binary"]);
  writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0, 1, 2, 3]));
  const binary = await getGitFileDiff(repo, path.join(repo, "blob.bin"));
  assert.equal(binary.binary, true);
  assert.equal(binary.oldContent, "");

  // Non-git directory: isGit=false, no throw.
  writeFileSync(path.join(plain, "x.txt"), "x");
  const notGit = await getGitFileDiff(plain, path.join(plain, "x.txt"));
  assert.equal(notGit.isGit, false);
});
