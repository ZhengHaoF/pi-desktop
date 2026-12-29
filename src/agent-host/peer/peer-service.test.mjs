/**
 * Peer service tests: root containment, traversal rejection, size caps and
 * method allowlisting. Real temp directories, no network.
 */ import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPeerRequestHandler, resolveEffectivePeerPolicy } from "./peer-service.ts";

function makeTree() {
  const base = mkdtempSync(path.join(tmpdir(), "pi-peer-service-"));
  const root = path.join(base, "exposed");
  const outside = path.join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(path.join(root, "hello.txt"), "hello peer");
  writeFileSync(path.join(root, "big.txt"), "x".repeat(2048));
  writeFileSync(path.join(outside, "secret.txt"), "do not read");
  return { base, root, outside };
}

/** Git children can still hold directory handles when a Windows test ends. */
function removeTree(target) {
  rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function request(id, method, params) {
  return { kind: "request", id, method, params };
}

test("peer.ping reports identity, capabilities and never touches the filesystem", async () => {
  const { base, root } = makeTree();
  try {
    const handle = createPeerRequestHandler({ hostId: "host-a", label: "PC-A", roots: [root], platform: "win32" });
    const response = await handle("host-b", request("p1", "peer.ping", null));
    assert.equal(response?.ok, true);
    assert.deepEqual(response?.result, {
      pong: true,
      hostId: "host-a",
      label: "PC-A",
      platform: "win32",
      roots: 1,
      capabilities: { write: true, shell: true },
      requireApproval: { write: false, shell: true },
    });
  } finally {
    removeTree(base);
  }
});

test("shared project roots widen the allowlist without rebuilding the handler", async () => {
  const { base, root, outside } = makeTree();
  try {
    let shared = [];
    const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root], sharedRoots: () => shared });
    const denied = await handle("host-b", request("s1", "peer.fs.read", { path: path.join(outside, "secret.txt") }));
    assert.equal(denied?.ok, false);
    assert.equal(denied?.error.code, "PEER_OUTSIDE_ROOT");

    shared = [outside];
    const allowed = await handle("host-b", request("s2", "peer.fs.read", { path: path.join(outside, "secret.txt") }));
    assert.equal(allowed?.ok, true);
    assert.equal(allowed?.result.content, "do not read");
  } finally {
    removeTree(base);
  }
});

test("read stays inside the exposed root and rejects traversal", async () => {
  const { base, root, outside } = makeTree();
  try {
    const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root] });
    const ok = await handle("host-b", request("r1", "peer.fs.read", { path: path.join(root, "hello.txt") }));
    assert.equal(ok?.ok, true);
    assert.equal(ok?.result.content, "hello peer");

    // Sibling directory outside the root.
    const escaped = await handle("host-b", request("r2", "peer.fs.read", { path: path.join(outside, "secret.txt") }));
    assert.equal(escaped?.ok, false);
    assert.equal(escaped?.error.code, "PEER_OUTSIDE_ROOT");

    // Traversal through the root itself.
    const dotdot = await handle(
      "host-b",
      request("r3", "peer.fs.read", { path: path.join(root, "..", "outside", "secret.txt") }),
    );
    assert.equal(dotdot?.ok, false);
    assert.equal(dotdot?.error.code, "PEER_OUTSIDE_ROOT");

    // Prefix siblings must not be mistaken for the root ("exposed-evil").
    const sibling = path.join(`${root}-evil`, "x.txt");
    mkdirSync(path.dirname(sibling), { recursive: true });
    writeFileSync(sibling, "nope");
    const prefixed = await handle("host-b", request("r4", "peer.fs.read", { path: sibling }));
    assert.equal(prefixed?.ok, false);
    assert.equal(prefixed?.error.code, "PEER_OUTSIDE_ROOT");
  } finally {
    removeTree(base);
  }
});

test("read caps size, rejects directories and reports missing paths", async () => {
  const { base, root } = makeTree();
  try {
    const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root], maxReadBytes: 1024 });
    const big = await handle("host-b", request("b1", "peer.fs.read", { path: path.join(root, "big.txt") }));
    assert.equal(big?.ok, true);
    assert.equal(big?.result.truncated, true);
    assert.equal(big?.result.content, "");
    assert.equal(big?.result.size, 2048);

    const dir = await handle("host-b", request("b2", "peer.fs.read", { path: root }));
    assert.equal(dir?.ok, false);
    assert.equal(dir?.error.code, "PEER_NOT_A_FILE");

    const missing = await handle("host-b", request("b3", "peer.fs.read", { path: path.join(root, "nope.txt") }));
    assert.equal(missing?.ok, false);
    assert.equal(missing?.error.code, "PEER_NOT_FOUND");
  } finally {
    removeTree(base);
  }
});

test("stat reports existence and size, and enforces the root", async () => {
  const { base, root, outside } = makeTree();
  try {
    const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root] });
    const file = await handle("host-b", request("s1", "peer.fs.stat", { path: path.join(root, "hello.txt") }));
    assert.equal(file?.ok, true);
    assert.equal(file?.result.exists, true);
    assert.equal(file?.result.isFile, true);
    assert.equal(file?.result.size, 10);

    const missing = await handle("host-b", request("s2", "peer.fs.stat", { path: path.join(root, "missing.txt") }));
    assert.equal(missing?.ok, true);
    assert.equal(missing?.result.exists, false);

    const outsideStat = await handle(
      "host-b",
      request("s3", "peer.fs.stat", { path: path.join(outside, "secret.txt") }),
    );
    assert.equal(outsideStat?.ok, false);
    assert.equal(outsideStat?.error.code, "PEER_OUTSIDE_ROOT");
  } finally {
    removeTree(base);
  }
});

test("read slices by line so a session can page a remote file", async () => {
  const { base, root } = makeTree();
  try {
    const lines = path.join(root, "lines.txt");
    writeFileSync(lines, "one\ntwo\nthree\nfour\n");
    const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root] });
    const slice = await handle("host-b", request("l1", "peer.fs.read", { path: lines, offset: 2, limit: 2 }));
    assert.equal(slice?.ok, true);
    assert.equal(slice?.result.content, "two\nthree");
    assert.equal(slice?.result.startLine, 2);
  } finally {
    removeTree(base);
  }
});

test("list, grep and find walk inside the root and refuse anything outside", async () => {
  const { base, root, outside } = makeTree();
  try {
    const nested = path.join(root, "src");
    mkdirSync(nested);
    writeFileSync(path.join(nested, "app.ts"), "const marker = 'remote-grep-hit';\n");
    writeFileSync(path.join(root, "README.md"), "# docs\n");
    const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root] });

    const listed = await handle("host-b", request("d1", "peer.fs.list", { path: root }));
    assert.equal(listed?.ok, true);
    const names = listed.result.entries.map((entry) => entry.name);
    assert.ok(names.includes("hello.txt"));
    assert.ok(names.includes(path.join("src", "app.ts")));

    const grepped = await handle("host-b", request("d2", "peer.fs.grep", { path: root, pattern: "remote-grep-hit" }));
    assert.equal(grepped?.ok, true);
    assert.equal(grepped.result.matches.length, 1);
    assert.equal(grepped.result.matches[0].line, 1);
    assert.ok(grepped.result.matches[0].path.endsWith("app.ts"));

    const found = await handle("host-b", request("d3", "peer.fs.find", { path: root, pattern: "*.ts" }));
    assert.equal(found?.ok, true);
    assert.equal(found.result.matches.length, 1);
    assert.ok(found.result.matches[0].path.endsWith("app.ts"));

    for (const [id, method] of [
      ["d4", "peer.fs.list"],
      ["d5", "peer.fs.grep"],
      ["d6", "peer.fs.find"],
    ]) {
      const denied = await handle("host-b", request(id, method, { path: outside, pattern: "x" }));
      assert.equal(denied?.ok, false, method);
      assert.equal(denied?.error.code, "PEER_OUTSIDE_ROOT", method);
    }

    const missingPattern = await handle("host-b", request("d7", "peer.fs.grep", { path: root }));
    assert.equal(missingPattern?.ok, false);
    assert.equal(missingPattern?.error.code, "PEER_INVALID_PARAM");
  } finally {
    removeTree(base);
  }
});

test("unknown peer methods and bad params are denied", async () => {
  const { base, root } = makeTree();
  try {
    const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root] });
    const unknown = await handle("host-b", request("u1", "sessions.list", null));
    assert.equal(unknown?.ok, false);
    assert.equal(unknown?.error.code, "FORBIDDEN");

    const noPath = await handle("host-b", request("u2", "peer.fs.read", {}));
    assert.equal(noPath?.ok, false);
    assert.equal(noPath?.error.code, "PEER_INVALID_PARAM");

    // A caller cannot reach another peer's identity through a spoofed param.
    const notRequest = await handle("host-b", { kind: "response", id: "u3", ok: true });
    assert.equal(notRequest, undefined);
  } finally {
    removeTree(base);
  }
});

/** Shell double: records inputs, never spawns. */
function fakeShell() {
  const calls = [];
  const aborted = [];
  return {
    calls,
    aborted,
    async run(input) {
      calls.push(input);
      return {
        exitCode: 0,
        stdout: `ran: ${input.command}`,
        stderr: "",
        timedOut: false,
        aborted: false,
        truncated: false,
        durationMs: 5,
      };
    },
    abort(requestId) {
      aborted.push(requestId);
      return true;
    },
    abortAll() {},
    runningCount() {
      return 0;
    },
  };
}

test("peer.fs.write creates and overwrites inside a root, and refuses the rest", async (t) => {
  const { base, root, outside } = makeTree();
  t.after(() => removeTree(base));
  const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root] });

  const created = await handle(
    "host-b",
    request("w1", "peer.fs.write", { path: path.join(root, "nested", "new.txt"), content: "remote says hi" }),
  );
  assert.equal(created?.ok, true);
  assert.equal(created.result.created, true);
  assert.equal(created.result.bytes, 14);
  assert.equal(readFileSync(path.join(root, "nested", "new.txt"), "utf8"), "remote says hi");

  const overwritten = await handle(
    "host-b",
    request("w2", "peer.fs.write", { path: path.join(root, "hello.txt"), content: "replaced" }),
  );
  assert.equal(overwritten?.ok, true);
  assert.equal(overwritten.result.created, false);
  assert.equal(readFileSync(path.join(root, "hello.txt"), "utf8"), "replaced");

  const escaped = await handle(
    "host-b",
    request("w3", "peer.fs.write", { path: path.join(outside, "secret.txt"), content: "nope" }),
  );
  assert.equal(escaped?.ok, false);
  assert.equal(escaped?.error.code, "PEER_OUTSIDE_ROOT");

  const traversal = await handle(
    "host-b",
    request("w4", "peer.fs.write", { path: path.join(root, "..", "outside", "secret.txt"), content: "nope" }),
  );
  assert.equal(traversal?.ok, false);
  assert.equal(traversal?.error.code, "PEER_OUTSIDE_ROOT");

  const huge = await handle(
    "host-b",
    request("w5", "peer.fs.write", { path: path.join(root, "huge.txt"), content: "x".repeat(5 * 1024 * 1024) }),
  );
  assert.equal(huge?.ok, false);
  assert.equal(huge?.error.code, "PEER_TOO_LARGE");
});

test("peer.fs.write respects the local write floor", async (t) => {
  const { base, root } = makeTree();
  t.after(() => removeTree(base));
  const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root], allow: { write: false } });
  const denied = await handle(
    "host-b",
    request("d1", "peer.fs.write", { path: path.join(root, "x.txt"), content: "x" }),
  );
  assert.equal(denied?.ok, false);
  assert.equal(denied?.error.code, "PEER_WRITE_DISABLED");
});

test("peer.fs.edit applies exact edits and rejects ambiguous or missing matches", async (t) => {
  const { base, root } = makeTree();
  t.after(() => removeTree(base));
  const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root] });
  const file = path.join(root, "exact.txt");
  writeFileSync(file, "alpha beta gamma\n");

  const applied = await handle(
    "host-b",
    request("e1", "peer.fs.edit", { path: file, edits: [{ oldText: "beta", newText: "BETA" }] }),
  );
  assert.equal(applied?.ok, true);
  assert.equal(applied.result.replacements, 1);
  assert.equal(readFileSync(file, "utf8"), "alpha BETA gamma\n");

  writeFileSync(file, "same same\n");
  const ambiguous = await handle(
    "host-b",
    request("e2", "peer.fs.edit", { path: file, edits: [{ oldText: "same", newText: "other" }] }),
  );
  assert.equal(ambiguous?.ok, false);
  assert.equal(ambiguous?.error.code, "PEER_EDIT_NOT_UNIQUE");

  const replaceAll = await handle(
    "host-b",
    request("e3", "peer.fs.edit", {
      path: file,
      edits: [{ oldText: "same", newText: "other" }],
      replaceAll: true,
    }),
  );
  assert.equal(replaceAll?.ok, true);
  assert.equal(readFileSync(file, "utf8"), "other other\n");

  const missing = await handle(
    "host-b",
    request("e4", "peer.fs.edit", { path: file, edits: [{ oldText: "absent", newText: "x" }] }),
  );
  assert.equal(missing?.ok, false);
  assert.equal(missing?.error.code, "PEER_EDIT_NO_MATCH");
});

test("peer.shell.exec needs a matching one-use approval ticket by default", async (t) => {
  const { base, root } = makeTree();
  t.after(() => removeTree(base));
  const shell = fakeShell();
  const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root], shell });

  const first = await handle("host-b", request("x1", "peer.shell.exec", { command: "echo hi", shell: "bash" }));
  assert.equal(first?.ok, false);
  assert.equal(first?.error.code, "PEER_APPROVAL_REQUIRED");
  assert.equal(typeof first?.error.detail.ticket, "string");
  assert.match(String(first?.error.detail.summary), /echo hi/);
  assert.equal(shell.calls.length, 0, "no command runs before the approval");

  const approved = await handle(
    "host-b",
    request("x2", "peer.shell.exec", {
      command: "echo hi",
      shell: "bash",
      approval: { ticket: first.error.detail.ticket },
    }),
  );
  assert.equal(approved?.ok, true);
  assert.equal(shell.calls.length, 1);
  assert.equal(approved.result.stdout, "ran: echo hi");
  assert.equal(approved.result.cwd, root);

  // The ticket is one-shot.
  const replayed = await handle(
    "host-b",
    request("x3", "peer.shell.exec", {
      command: "echo hi",
      shell: "bash",
      approval: { ticket: first.error.detail.ticket },
    }),
  );
  assert.equal(replayed?.ok, false);
  assert.equal(replayed?.error.code, "PEER_APPROVAL_REQUIRED");

  // A ticket issued for one command cannot approve another.
  const otherTicket = (await handle("host-b", request("x4", "peer.shell.exec", { command: "rm -rf /", shell: "bash" })))
    .error.detail.ticket;
  const swapped = await handle(
    "host-b",
    request("x5", "peer.shell.exec", { command: "echo hi", shell: "bash", approval: { ticket: otherTicket } }),
  );
  assert.equal(swapped?.ok, false);
  assert.equal(swapped?.error.code, "PEER_APPROVAL_REQUIRED");
  assert.equal(shell.calls.length, 1);
});

test("peer.shell.exec enforces the shell floor, cwd containment and abort forwarding", async (t) => {
  const { base, root, outside } = makeTree();
  t.after(() => removeTree(base));
  const shell = fakeShell();
  const handle = createPeerRequestHandler({
    hostId: "host-a",
    roots: [root],
    shell,
    requireApproval: { shell: false },
  });

  const ran = await handle("host-b", request("s1", "peer.shell.exec", { command: "pwd", shell: "bash", cwd: root }));
  assert.equal(ran?.ok, true);

  const outsideCwd = await handle(
    "host-b",
    request("s2", "peer.shell.exec", { command: "pwd", shell: "bash", cwd: outside }),
  );
  assert.equal(outsideCwd?.ok, false);
  assert.equal(outsideCwd?.error.code, "PEER_OUTSIDE_ROOT");

  const badShell = await handle("host-b", request("s3", "peer.shell.exec", { command: "pwd", shell: "zsh" }));
  assert.equal(badShell?.ok, false);
  assert.equal(badShell?.error.code, "PEER_INVALID_PARAM");

  const aborted = await handle("host-b", request("s4", "peer.shell.abort", { requestId: "call-9" }));
  assert.equal(aborted?.ok, true);
  assert.deepEqual(shell.aborted, ["call-9"]);

  const disabled = createPeerRequestHandler({ hostId: "host-a", roots: [root], shell, allow: { shell: false } });
  const refused = await disabled("host-b", request("s5", "peer.shell.exec", { command: "pwd", shell: "bash" }));
  assert.equal(refused?.ok, false);
  assert.equal(refused?.error.code, "PEER_SHELL_DISABLED");
});

test("dispose kills every command still running for peers", async (t) => {
  const { base, root } = makeTree();
  t.after(() => removeTree(base));
  const shell = fakeShell();
  let abortedAll = 0;
  shell.abortAll = () => {
    abortedAll += 1;
  };
  const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root], shell });
  handle.dispose();
  assert.equal(abortedAll, 1, "unpair/rebuild must not leave a remote command running");
});

test("peer.audit.list returns both sides' most recent calls and feeds the audit sink", async (t) => {
  const { base, root } = makeTree();
  t.after(() => removeTree(base));
  const sink = [];
  const shell = fakeShell();
  const handle = createPeerRequestHandler({
    hostId: "host-a",
    roots: [root],
    shell,
    requireApproval: { shell: false },
    audit: (entry) => sink.push(entry),
  });

  await handle("host-b", request("a1", "peer.fs.write", { path: path.join(root, "audit.txt"), content: "x" }));
  await handle("host-b", request("a2", "peer.shell.exec", { command: "true", shell: "bash", requestId: "call-1" }));

  assert.equal(sink.length, 2);
  assert.deepEqual(
    sink.map((entry) => entry.method),
    ["peer.fs.write", "peer.shell.exec"],
  );
  assert.equal(
    sink.every((entry) => entry.fromHostId === "host-b"),
    true,
  );
  assert.equal(sink[1].requestId, "call-1");

  const listed = await handle("host-b", request("a3", "peer.audit.list", { limit: 2 }));
  assert.equal(listed?.ok, true);
  assert.equal(listed.result.hostId, "host-a");
  assert.deepEqual(
    listed.result.entries.map((entry) => entry.method),
    ["peer.shell.exec", "peer.fs.write"],
  );
});

test("app-level project methods go through injected extras and fail closed without them", async (t) => {
  const { base, root } = makeTree();
  t.after(() => removeTree(base));
  const seen = [];
  const handle = createPeerRequestHandler({
    hostId: "host-a",
    roots: [root],
    extras: {
      "peer.project.list": async (fromHostId) => {
        seen.push(fromHostId);
        return { hostId: "host-a", projects: [{ id: "proj:x", revision: 1 }] };
      },
      "peer.project.roots": async () => ({ hostId: "host-a", roots: [{ path: root, label: "root" }] }),
      "peer.project.upsert": async () => {
        throw new Error("wrong owner");
      },
    },
  });

  const listed = await handle("host-b", request("p1", "peer.project.list", {}));
  assert.deepEqual(listed?.result, { hostId: "host-a", projects: [{ id: "proj:x", revision: 1 }] });
  assert.deepEqual(seen, ["host-b"]);

  const roots = await handle("host-b", request("p1r", "peer.project.roots", {}));
  assert.deepEqual(roots?.result, { hostId: "host-a", roots: [{ path: root, label: "root" }] });

  // A handler error becomes a structured failure, not a dropped frame.
  const failed = await handle("host-b", request("p2", "peer.project.upsert", { project: {} }));
  assert.equal(failed?.ok, false);
  assert.equal(failed?.error.code, "PEER_PROJECT_FAILED");
  assert.match(failed?.error.message ?? "", /wrong owner/);

  // Allowlisted but unserved (no registry wired) is an explicit refusal.
  const unsupported = await handle("host-b", request("p3", "peer.project.delete", { projectId: "proj:x" }));
  assert.equal(unsupported?.ok, false);
  assert.equal(unsupported?.error.code, "PEER_UNSUPPORTED");

  // Project frames never need an approval ticket or a path.
  assert.equal(
    (await handle("host-b", request("p4", "peer.fs.read", { path: path.join(root, "hello.txt") }))).ok,
    true,
  );
});

test("peer.fs.list respects maxDepth=1 without truncating top-level entries inside deep trees", async (t) => {
  const { base, root } = makeTree();
  t.after(() => removeTree(base));
  // Build a nested dir before top-level files lexicographically ("aaa") with >20 descendants.
  const nested = path.join(root, "aaa");
  mkdirSync(nested);
  for (let i = 0; i < 25; i++) {
    writeFileSync(path.join(nested, `nested-${i}.txt`), "n");
  }
  const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root] });
  const response = await handle("host-b", request("list-d1", "peer.fs.list", { path: root, maxDepth: 1 }));
  assert.equal(response?.ok, true);
  assert.equal(response.result.truncated, false);
  const names = response.result.entries.map((entry) => entry.name);
  assert.deepEqual(names.sort(), ["aaa", "big.txt", "hello.txt"]);
});

test("peer.fs.readBinary returns bounded base64 chunks and enforces the root", async (t) => {
  const { base, root, outside } = makeTree();
  t.after(() => removeTree(base));
  const payload = Buffer.from([0, 1, 2, 250, 251, 252, 7, 8]);
  writeFileSync(path.join(root, "blob.bin"), payload);
  const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root] });
  const target = path.join(root, "blob.bin");

  const first = await handle("host-b", request("b1", "peer.fs.readBinary", { path: target, offset: 0, length: 5 }));
  assert.equal(first?.ok, true);
  assert.equal(first.result.size, 8);
  assert.equal(first.result.eof, false);
  assert.deepEqual(Buffer.from(first.result.base64, "base64"), payload.subarray(0, 5));

  const second = await handle("host-b", request("b2", "peer.fs.readBinary", { path: target, offset: 5, length: 5 }));
  assert.equal(second.result.eof, true);
  assert.deepEqual(Buffer.from(second.result.base64, "base64"), payload.subarray(5));

  // Past EOF is an empty, terminal chunk.
  const past = await handle("host-b", request("b3", "peer.fs.readBinary", { path: target, offset: 8, length: 4 }));
  assert.equal(past.result.base64, "");
  assert.equal(past.result.eof, true);

  // Invalid bounds and outside-root paths fail closed.
  const bad = await handle("host-b", request("b4", "peer.fs.readBinary", { path: target, offset: -1, length: 4 }));
  assert.equal(bad?.ok, false);
  assert.equal(bad.error.code, "PEER_INVALID_PARAM");
  const tooBig = await handle(
    "host-b",
    request("b5", "peer.fs.readBinary", { path: target, offset: 0, length: 3 * 1024 * 1024 }),
  );
  assert.equal(tooBig?.ok, false);
  assert.equal(tooBig.error.code, "PEER_INVALID_PARAM");
  const escaped = await handle(
    "host-b",
    request("b6", "peer.fs.readBinary", { path: path.join(outside, "secret.txt"), offset: 0, length: 4 }),
  );
  assert.equal(escaped?.ok, false);
  assert.equal(escaped.error.code, "PEER_OUTSIDE_ROOT");
});

test("peer.git.status and peer.git.diff serve read-only git state inside the root", async (t) => {
  const { base, root, outside } = makeTree();
  t.after(() => removeTree(base));
  const { execFileSync } = await import("node:child_process");
  const git = (args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  git(["init", "-q"]);
  git(["config", "user.email", "peer@test.local"]);
  git(["config", "user.name", "Peer Test"]);
  writeFileSync(path.join(root, "tracked.txt"), "line one\n");
  git(["add", "tracked.txt"]);
  git(["commit", "-q", "-m", "init"]);
  writeFileSync(path.join(root, "tracked.txt"), "line one\nline two\n");
  writeFileSync(path.join(root, "fresh.txt"), "untracked\n");

  const handle = createPeerRequestHandler({ hostId: "host-a", roots: [root] });
  const status = await handle("host-b", request("g1", "peer.git.status", { path: root }));
  assert.equal(status?.ok, true);
  assert.equal(status.result.isGit, true);
  assert.equal(status.result.modified, 1);
  // makeTree's hello.txt and big.txt are untracked too, plus fresh.txt.
  assert.equal(status.result.untracked, 3);

  const diff = await handle("host-b", request("g2", "peer.git.diff", { path: path.join(root, "tracked.txt") }));
  assert.equal(diff?.ok, true);
  assert.equal(diff.result.isGit, true);
  assert.equal(diff.result.binary, false);
  assert.equal(diff.result.oldContent, "line one\n");
  assert.equal(diff.result.newContent, "line one\nline two\n");

  // Untracked files diff against an empty old side.
  const fresh = await handle("host-b", request("g3", "peer.git.diff", { path: path.join(root, "fresh.txt") }));
  assert.equal(fresh.result.oldContent, "");
  assert.equal(fresh.result.newContent, "untracked\n");

  // Binary content returns metadata only.
  writeFileSync(path.join(root, "blob.bin"), Buffer.from([0, 1, 2]));
  const binary = await handle("host-b", request("g4", "peer.git.diff", { path: path.join(root, "blob.bin") }));
  assert.equal(binary.result.binary, true);
  assert.equal(binary.result.oldContent, "");

  // Outside-root git requests fail closed; non-git dirs report isGit=false.
  const escaped = await handle("host-b", request("g5", "peer.git.status", { path: outside }));
  assert.equal(escaped?.ok, false);
  assert.equal(escaped.error.code, "PEER_OUTSIDE_ROOT");
  const plain = createPeerRequestHandler({ hostId: "host-a", roots: [outside] });
  const notGit = await plain("host-b", request("g6", "peer.git.status", { path: outside }));
  assert.equal(notGit?.ok, true);
  assert.equal(notGit.result.isGit, false);
});

test("PEER_SHELL_UNAVAILABLE suggests available alternative shell and peer.ping includes shells", async (t) => {
  const { base, root } = makeTree();
  t.after(() => removeTree(base));
  const unavailableShell = {
    run: async () => ({
      exitCode: null,
      stdout: "",
      stderr: "spawn bash.exe ENOENT",
      timedOut: false,
      aborted: false,
      truncated: false,
      durationMs: 1,
      unavailable: true,
    }),
    abort: () => false,
    abortAll: () => {},
    runningCount: () => 0,
  };
  const handle = createPeerRequestHandler({
    hostId: "host-a",
    label: "WinBox",
    roots: [root],
    platform: "win32",
    requireApproval: { shell: false },
    shell: unavailableShell,
    availableShells: () => ["powershell"],
  });
  const ping = await handle("host-b", request("p1", "peer.ping", null));
  assert.deepEqual(ping?.result?.shells, ["powershell"]);
  const res = await handle("host-b", request("s1", "peer.shell.exec", { shell: "bash", command: "ls", cwd: root }));
  assert.equal(res?.ok, false);
  assert.equal(res?.error.code, "PEER_SHELL_UNAVAILABLE");
  assert.match(res?.error.message, /retry with shell="powershell"/);
});

test("resolveEffectivePeerPolicy applies global -> device -> project precedence with strictest-wins conflicts", () => {
  const globalAllow = { write: true, shell: true };
  const globalRequireApproval = { write: false, shell: true };

  assert.deepEqual(resolveEffectivePeerPolicy({ globalAllow, globalRequireApproval }), {
    allowWrite: true,
    allowShell: true,
    requireWriteApproval: false,
    requireShellApproval: true,
    source: "global",
    matchedProjectIds: [],
  });

  // Device override relaxes shell approval for a trusted host.
  const deviceOnly = resolveEffectivePeerPolicy({
    globalAllow,
    globalRequireApproval,
    peerPolicy: { allow: { shell: true }, requireApproval: { shell: false } },
  });
  assert.equal(deviceOnly.requireShellApproval, false);
  assert.equal(deviceOnly.source, "peer");

  // Single project override beats the device override.
  const projectOverride = resolveEffectivePeerPolicy({
    globalAllow,
    globalRequireApproval,
    peerPolicy: { allow: { shell: true }, requireApproval: { shell: false } },
    matchedProjects: [{ projectId: "proj:a", policy: { allow: { write: false }, requireApproval: { shell: true } } }],
  });
  assert.equal(projectOverride.allowWrite, false);
  assert.equal(projectOverride.requireShellApproval, true);
  assert.equal(projectOverride.source, "project");

  // Multiple overlapping projects take the strictest effective value per switch.
  const conflict = resolveEffectivePeerPolicy({
    globalAllow,
    globalRequireApproval,
    peerPolicy: { allow: { shell: true }, requireApproval: { shell: false } },
    matchedProjects: [
      { projectId: "proj:lenient", policy: { allow: { write: true }, requireApproval: { shell: false } } },
      { projectId: "proj:strict", policy: { allow: { write: false }, requireApproval: { shell: true } } },
    ],
  });
  assert.equal(conflict.allowWrite, false);
  assert.equal(conflict.requireShellApproval, true);
  assert.equal(conflict.source, "conflict");
});

test("peer service enforces per-device and per-project overrides across shell, write, and transfer", async (t) => {
  const { base, root } = makeTree();
  const projectA = path.join(root, "proj-a");
  const projectB = path.join(root, "proj-b");
  mkdirSync(projectA);
  mkdirSync(projectB);
  t.after(() => removeTree(base));

  const audits = [];
  const handle = createPeerRequestHandler({
    hostId: "host-a",
    roots: [root],
    allow: { write: true, shell: true },
    requireApproval: { write: false, shell: true },
    peerPolicies: {
      "host-trusted": { allow: { shell: true }, requireApproval: { shell: false } },
    },
    sharedProjectRoots: () => [
      { projectId: "proj:a", path: projectA },
      { projectId: "proj:b", path: projectB },
    ],
    projectPolicies: {
      "proj:a": { allow: { write: false }, requireApproval: { shell: true } },
    },
    audit: (entry) => audits.push(entry),
    shell: {
      run: async ({ command }) => ({
        stdout: `ran:${command}`,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        aborted: false,
        durationMs: 1,
      }),
      abort: () => false,
      abortAll: () => {},
      runningCount: () => 0,
    },
  });

  // Trusted host skips shell approval in proj-b (no project override).
  const okRun = await handle(
    "host-trusted",
    request("t1", "peer.shell.exec", { shell: "bash", command: "echo hi", cwd: projectB }),
  );
  assert.equal(okRun?.ok, true);

  // proj-a tightens shell approval back on even for the trusted host.
  const needsApproval = await handle(
    "host-trusted",
    request("t2", "peer.shell.exec", { shell: "bash", command: "echo hi", cwd: projectA }),
  );
  assert.equal(needsApproval?.ok, false);
  assert.equal(needsApproval?.error.code, "PEER_APPROVAL_REQUIRED");
  assert.equal(audits.at(-1).policySource, "project:proj:a");

  // proj-a blocks writes and transfer writes.
  const deniedWrite = await handle(
    "host-trusted",
    request("t3", "peer.fs.write", { path: path.join(projectA, "a.txt"), content: "x" }),
  );
  assert.equal(deniedWrite?.ok, false);
  assert.equal(deniedWrite?.error.code, "PEER_WRITE_DISABLED");
  const deniedTransfer = handle.authorizeTransferWrite("host-trusted", {
    targetPath: path.join(projectA, "a.bin"),
    fileName: "a.bin",
    size: 4,
    sha256: "0".repeat(64),
  });
  assert.equal(deniedTransfer.ok, false);
  assert.equal(deniedTransfer.code, "PEER_WRITE_DISABLED");
});
