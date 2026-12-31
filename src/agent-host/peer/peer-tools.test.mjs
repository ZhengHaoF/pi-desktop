/**
 * `host` routing on session tools, wired to the real peer service handler: no
 * network, but the request/response shape is the one the gateway carries.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPeerRequestHandler } from "./peer-service.ts";
import { clearRememberedRemoteShellApprovals, withPeerHostRouting } from "./peer-tools.ts";
import { setPeerToolRouter } from "./peer-router.ts";

function fakeTool(name, calls, response) {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async execute(_id, input) {
      calls.push({ name, input });
      return response;
    },
  };
}

function routeTo(handler, hostId = "host-a") {
  const requests = [];
  return {
    requests,
    router: {
      selfHostId: () => hostId,
      hosts: () => ["host-b"],
      async request(peer, method, params) {
        requests.push({ peer, method, params });
        return handler(hostId, { kind: "request", id: `q-${requests.length}`, method, params });
      },
    },
  };
}

test("session tools: no host keeps local execution, a paired host goes remote", async (t) => {
  const base = mkdtempSync(path.join(tmpdir(), "pi-peer-tools-"));
  const root = path.join(base, "exposed");
  mkdirSync(root);
  writeFileSync(path.join(root, "a.txt"), "alpha\nbeta\n");
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", "b.ts"), "export const hit = 'needle';\n");
  const handle = createPeerRequestHandler({ hostId: "host-b", roots: [root] });
  const { router, requests } = routeTo(handle);
  setPeerToolRouter(router);
  t.after(() => {
    setPeerToolRouter(null);
    rmSync(base, { recursive: true, force: true });
  });

  const localCalls = [];
  const localResponse = { content: [{ type: "text", text: "local" }], details: {} };
  const tools = withPeerHostRouting([fakeTool("read", localCalls, localResponse)]);
  const read = tools.find((tool) => tool.name === "read");

  // No host → untouched local tool.
  const local = await read.execute("1", { path: "/local/file" }, undefined, undefined, {});
  assert.equal(local, localResponse);
  assert.equal(localCalls.length, 1);

  // Self hostId → also local, not a peer round-trip.
  await read.execute("2", { host: "host-a", path: "/local/file" }, undefined, undefined, {});
  assert.equal(localCalls.length, 2);
  assert.equal(requests.length, 0);

  // Paired host → remote read with line paging forwarded.
  const remote = await read.execute(
    "3",
    { host: "host-b", path: path.join(root, "a.txt"), offset: 2, limit: 1 },
    undefined,
    undefined,
    {},
  );
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    peer: "host-b",
    method: "peer.fs.read",
    params: { path: path.join(root, "a.txt"), offset: 2, limit: 1 },
  });
  assert.match(remote.content[0].text, /beta/);
  assert.match(remote.content[0].text, /host-b/);

  // grep / find / ls map to their peer methods and format like local output.
  const grepTool = withPeerHostRouting([fakeTool("grep", [], { content: [], details: {} })]).find(
    (tool) => tool.name === "grep",
  );
  const grepResult = await grepTool.execute(
    "4",
    { host: "host-b", path: root, pattern: "needle" },
    undefined,
    undefined,
    {},
  );
  assert.equal(requests.at(-1).method, "peer.fs.grep");
  assert.match(grepResult.content[0].text, /b\.ts:1:/);

  const findTool = withPeerHostRouting([fakeTool("find", [], { content: [], details: {} })]).find(
    (tool) => tool.name === "find",
  );
  const findResult = await findTool.execute(
    "5",
    { host: "host-b", path: root, pattern: "*.ts" },
    undefined,
    undefined,
    {},
  );
  assert.equal(requests.at(-1).method, "peer.fs.find");
  assert.match(findResult.content[0].text, /b\.ts/);

  const lsTool = withPeerHostRouting([fakeTool("ls", [], { content: [], details: {} })]).find(
    (tool) => tool.name === "ls",
  );
  const lsResult = await lsTool.execute("6", { host: "host-b", path: root }, undefined, undefined, {});
  assert.equal(requests.at(-1).method, "peer.fs.list");
  assert.match(lsResult.content[0].text, /dir src/);

  // Unknown host never reaches the router.
  const before = requests.length;
  await assert.rejects(read.execute("7", { host: "host-z", path: "/x" }, undefined, undefined, {}), /unknown host/);
  assert.equal(requests.length, before);

  // A remote refusal is surfaced with its peer error code.
  await assert.rejects(
    read.execute("8", { host: "host-b", path: path.join(base, "outside.txt") }, undefined, undefined, {}),
    /PEER_OUTSIDE_ROOT/,
  );
});

/** Shell double for the peer service: records the run, returns fixed output. */
function fakeShell() {
  const calls = [];
  return {
    calls,
    async run(input) {
      calls.push(input);
      return {
        exitCode: 0,
        stdout: `remote ran: ${input.command}`,
        stderr: "",
        timedOut: false,
        aborted: false,
        truncated: false,
        durationMs: 3,
      };
    },
    abort() {
      return false;
    },
    abortAll() {},
    runningCount() {
      return 0;
    },
  };
}

test("session tools: write, edit and shell reach the peer, with an approval prompt", async (t) => {
  const base = mkdtempSync(path.join(tmpdir(), "pi-peer-tools-m2-"));
  const root = path.join(base, "exposed");
  mkdirSync(root);
  const shell = fakeShell();
  const handle = createPeerRequestHandler({ hostId: "host-b", roots: [root], shell });
  const requests = [];
  const router = {
    selfHostId: () => "host-a",
    hosts: () => ["host-b"],
    async request(peer, method, params) {
      requests.push({ peer, method, params });
      return handle("host-b", { kind: "request", id: `q-${requests.length}`, method, params });
    },
  };
  setPeerToolRouter(router);
  t.after(() => {
    setPeerToolRouter(null);
    rmSync(base, { recursive: true, force: true });
  });

  const confirmations = [];
  const context = {
    hasUI: true,
    ui: {
      async confirm(title, message) {
        confirmations.push({ title, message });
        return true;
      },
    },
  };
  const localCalls = [];
  const tools = withPeerHostRouting([
    fakeTool("write", localCalls, { content: [], details: {} }),
    fakeTool("edit", localCalls, { content: [], details: {} }),
    fakeTool("bash", localCalls, { content: [], details: {} }),
  ]);

  // Remote write: real file appears on the "other" machine.
  const written = await tools
    .find((tool) => tool.name === "write")
    .execute(
      "w1",
      { host: "host-b", path: path.join(root, "remote.txt"), content: "from host-a" },
      undefined,
      undefined,
      context,
    );
  assert.equal(requests.at(-1).method, "peer.fs.write");
  assert.match(written.content[0].text, /Wrote 11 bytes \(created\)/);
  assert.equal(readFileSync(path.join(root, "remote.txt"), "utf8"), "from host-a");

  // Remote edit applies exact replacements on that machine only.
  const edited = await tools
    .find((tool) => tool.name === "edit")
    .execute(
      "e1",
      { host: "host-b", path: path.join(root, "remote.txt"), edits: [{ oldText: "host-a", newText: "host-b" }] },
      undefined,
      undefined,
      context,
    );
  assert.equal(requests.at(-1).method, "peer.fs.edit");
  assert.match(edited.content[0].text, /Applied 1 replacement/);
  assert.equal(readFileSync(path.join(root, "remote.txt"), "utf8"), "from host-b");

  // Remote shell: PEER_APPROVAL_REQUIRED → one UI confirm → retry with ticket.
  const shellTool = tools.find((tool) => tool.name === "bash");
  const beforeConfirm = requests.length;
  const ran = await shellTool.execute(
    "b1",
    { host: "host-b", command: "npm test", timeout: 30 },
    undefined,
    undefined,
    context,
  );
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0].message, /npm test/);
  const trial = requests.slice(beforeConfirm);
  assert.equal(trial.length, 2, "challenge then retry");
  assert.equal(trial[0].params.approval, undefined);
  assert.equal(typeof trial[1].params.approval.ticket, "string");
  assert.equal(trial[1].params.shell, "bash");
  assert.equal(trial[1].params.timeoutMs, 30_000);
  assert.equal(shell.calls.length, 1);
  assert.match(ran.content[0].text, /remote ran: npm test/);
  assert.match(ran.content[0].text, /Exit code: 0/);

  // A denied confirmation never reaches the remote machine.
  const denying = {
    hasUI: true,
    ui: {
      async confirm() {
        return false;
      },
    },
  };
  const beforeDenied = shell.calls.length;
  await assert.rejects(
    shellTool.execute("b2", { host: "host-b", command: "rm -rf /tmp/x" }, undefined, undefined, denying),
    /PEER_APPROVAL_DENIED/,
  );
  assert.equal(shell.calls.length, beforeDenied);

  // No dialog available (headless peer call) fails closed.
  await assert.rejects(
    shellTool.execute("b3", { host: "host-b", command: "whoami" }, undefined, undefined, { hasUI: false }),
    /PEER_APPROVAL_DENIED/,
  );
});

test("session tools: aborting a remote shell sends peer.shell.abort and rejects promptly", async (t) => {
  const pending = [];
  const router = {
    selfHostId: () => "host-a",
    hosts: () => ["host-b"],
    request(peer, method, params) {
      pending.push({ peer, method, params });
      if (method === "peer.shell.exec") return new Promise(() => {});
      return Promise.resolve({ ok: true, result: { aborted: true, requestId: params.requestId } });
    },
  };
  setPeerToolRouter(router);
  t.after(() => setPeerToolRouter(null));

  const tool = withPeerHostRouting([fakeTool("bash", [], { content: [], details: {} })]).find(
    (candidate) => candidate.name === "bash",
  );
  const controller = new globalThis.AbortController();
  const call = tool.execute("shell-7", { host: "host-b", command: "sleep 999" }, controller.signal, undefined, {
    hasUI: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(call, /aborted/i);
  const abortFrame = pending.find((entry) => entry.method === "peer.shell.abort");
  assert.ok(abortFrame, "abort must be forwarded over the peer plane");
  assert.equal(abortFrame.params.requestId, "shell-7");
});

test("remote-only routing defaults host and cwd, remaps anchor paths, and refuses local fallback", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-peer-remote-only-"));
  const remoteRoot = path.join(dir, "remote-server");
  const anchor = path.join(dir, "anchor");
  mkdirSync(remoteRoot);
  mkdirSync(anchor);
  writeFileSync(path.join(remoteRoot, "package.json"), '{"name":"srv"}\n');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const requests = [];
  const router = {
    selfHostId: () => "host-a",
    hosts: () => ["host-b"],
    request(peer, method, params) {
      requests.push({ peer, method, params });
      if (method === "peer.fs.read") {
        return Promise.resolve({
          ok: true,
          result: { path: params.path, content: readFileSync(params.path, "utf8"), truncated: false },
        });
      }
      if (method === "peer.fs.list") {
        return Promise.resolve({
          ok: true,
          result: { path: params.path, entries: [{ name: "package.json", type: "file" }] },
        });
      }
      if (method === "peer.shell.exec") {
        return Promise.resolve({ ok: true, result: { cwd: params.cwd, stdout: "ok", stderr: "", exitCode: 0 } });
      }
      return Promise.resolve({ ok: false, error: { code: "UNEXPECTED", message: method } });
    },
  };
  setPeerToolRouter(router);
  t.after(() => setPeerToolRouter(null));

  const localCalls = [];
  const tools = withPeerHostRouting(
    [
      fakeTool("read", localCalls, { content: [], details: {} }),
      fakeTool("ls", localCalls, { content: [], details: {} }),
      fakeTool("bash", localCalls, { content: [], details: {} }),
    ],
    { remoteOnly: true, defaultHostId: "host-b", defaultCwd: remoteRoot, anchorCwd: anchor },
  );

  // Relative path and anchor path both resolve onto the remote root without passing host.
  const relRead = await tools.find((c) => c.name === "read").execute("r1", { path: "package.json" });
  assert.match(relRead.content[0].text, /"name":"srv"/);
  assert.equal(requests.at(-1).peer, "host-b");
  assert.equal(requests.at(-1).params.path, path.join(remoteRoot, "package.json"));

  await tools.find((c) => c.name === "read").execute("r2", { path: path.join(anchor, "package.json") });
  assert.equal(requests.at(-1).params.path, path.join(remoteRoot, "package.json"));

  // Omitted ls path & omitted bash cwd both default to remoteRoot.
  await tools.find((c) => c.name === "ls").execute("l1", {});
  assert.equal(requests.at(-1).params.path, remoteRoot);

  await tools.find((c) => c.name === "bash").execute("b1", { command: "npm test" });
  assert.equal(requests.at(-1).params.cwd, remoteRoot);
  assert.equal(localCalls.length, 0);

  // Explicit selfHostId is rejected.
  await assert.rejects(
    tools.find((c) => c.name === "read").execute("r3", { host: "host-a", path: "package.json" }),
    /no local folders/,
  );

  // Disconnected peer plane fails closed instead of running on local anchor.
  setPeerToolRouter(null);
  const disconnectedTools = withPeerHostRouting([fakeTool("read", localCalls, { content: [], details: {} })], {
    remoteOnly: true,
    defaultHostId: "host-b",
    defaultCwd: remoteRoot,
    anchorCwd: anchor,
  });
  await assert.rejects(
    disconnectedTools.find((c) => c.name === "read").execute("r4", { path: "package.json" }),
    /Peer plane is not connected/,
  );
  assert.equal(localCalls.length, 0);
});

test("bash tool allows explicit shell='powershell' on remote peers and rejects it locally", async () => {
  const requests = [];
  setPeerToolRouter({
    selfHostId: () => "host-a",
    hosts: () => ["host-b"],
    request(peer, method, params) {
      requests.push({ peer, method, params });
      return Promise.resolve({
        ok: true,
        result: { cwd: params.cwd ?? "C:\\work", stdout: "ok", stderr: "", exitCode: 0 },
      });
    },
  });
  try {
    const localCalls = [];
    const tools = withPeerHostRouting([fakeTool("bash", localCalls, { content: [], details: {} })]);
    const bashTool = tools.find((c) => c.name === "bash");
    assert.deepEqual(bashTool.parameters.properties.shell.enum, ["bash", "powershell"]);

    await bashTool.execute("b-ps", { host: "host-b", command: "Get-Location", shell: "powershell", cwd: "C:\\work" });
    assert.equal(requests.at(-1).method, "peer.shell.exec");
    assert.equal(requests.at(-1).params.shell, "powershell");

    await assert.rejects(
      bashTool.execute("b-local-ps", { command: "Get-Location", shell: "powershell" }),
      /only supported when targeting a paired remote host/,
    );
    assert.equal(localCalls.length, 0);
  } finally {
    setPeerToolRouter(null);
  }
});

test("session tools: a missing remote default directory names the directory and how to create it", async (t) => {
  setPeerToolRouter({
    selfHostId: () => "host-a",
    hosts: () => ["host-b"],
    request(_peer, method, params) {
      const what = method === "peer.shell.exec" ? "cwd" : "path";
      const target = method === "peer.shell.exec" ? params.cwd : params.path;
      return Promise.resolve({
        ok: false,
        error: { code: "PEER_NOT_FOUND", message: `${what} does not exist: ${target}` },
      });
    },
  });
  t.after(() => setPeerToolRouter(null));
  const defaults = {
    remoteOnly: true,
    defaultHostId: "host-b",
    defaultCwd: "D:\\work\\test2",
    anchorCwd: "D:\\work\\anchor",
  };
  const tools = withPeerHostRouting([fakeTool("bash", [], {}), fakeTool("ls", [], {})], defaults);

  // bash and ls route to the default directory: the plain error plus the recovery hint.
  await assert.rejects(tools.find((tool) => tool.name === "bash").execute("b1", { command: "ls" }), (error) => {
    assert.match(
      error.message,
      /^PEER_NOT_FOUND on host-b: cwd does not exist: D:\\work\\test2\. This is the project's default directory/,
    );
    assert.match(error.message, /has not been created there yet/);
    assert.match(error.message, /mkdir -p 'D:\/work\/test2'/);
    return true;
  });
  await assert.rejects(
    tools.find((tool) => tool.name === "ls").execute("l1", {}),
    /pass an explicit path inside the host's exposed directories/,
  );

  // A directory the caller chose itself gets the plain error only.
  await assert.rejects(
    tools.find((tool) => tool.name === "bash").execute("b2", { command: "ls", cwd: "D:\\work\\other" }),
    (error) => /^PEER_NOT_FOUND on host-b: cwd does not exist: D:\\work\\other$/.test(error.message),
  );
  await assert.rejects(
    tools.find((tool) => tool.name === "bash").execute("b3", { command: "ls", cwd: "D:\\work\\test2\\missing" }),
    (error) => !/has not been created there yet/.test(error.message),
  );
});

test("session tools: remembers remote shell approval per session and clears on PEER_SHELL_DISABLED", async (t) => {
  clearRememberedRemoteShellApprovals();
  t.after(() => clearRememberedRemoteShellApprovals());
  const selectPrompts = [];
  let shellDisabled = false;
  let ticketCounter = 0;
  setPeerToolRouter({
    selfHostId: () => "host-a",
    hosts: () => ["host-b"],
    request(_peer, method, params) {
      if (shellDisabled) {
        return Promise.resolve({ ok: false, error: { code: "PEER_SHELL_DISABLED", message: "disabled" } });
      }
      if (!params.approval?.ticket) {
        ticketCounter += 1;
        return Promise.resolve({
          ok: false,
          error: {
            code: "PEER_APPROVAL_REQUIRED",
            message: "approval required",
            detail: { ticket: `t-${ticketCounter}`, summary: `run bash: ${params.command}` },
          },
        });
      }
      return Promise.resolve({
        ok: true,
        result: { cwd: params.cwd ?? "D:\\work", stdout: "ok", stderr: "", exitCode: 0 },
      });
    },
  });
  t.after(() => setPeerToolRouter(null));

  const tools = withPeerHostRouting([fakeTool("bash", [], { content: [], details: {} })], {
    hostLabels: { "host-b": "ZHF-WORK" },
  });
  const bashTool = tools.find((c) => c.name === "bash");

  const makeCtx = (sessionId, choice) => ({
    hasUI: true,
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      async select(title, options) {
        selectPrompts.push({ title, options });
        return choice;
      },
    },
  });

  // Choosing deny never remembers the host.
  await assert.rejects(
    bashTool.execute("s1", { host: "host-b", command: "echo hi" }, undefined, undefined, makeCtx("sess-1", "拒绝")),
    /PEER_APPROVAL_DENIED/,
  );
  assert.match(selectPrompts[0].title, /ZHF-WORK \(host-b\)/);

  // Choosing "allow for session" remembers only for sess-1.
  await bashTool.execute(
    "s2",
    { host: "host-b", command: "echo one" },
    undefined,
    undefined,
    makeCtx("sess-1", "本会话允许此电脑执行命令"),
  );
  assert.equal(selectPrompts.length, 2);

  // Second call in sess-1 skips prompting and auto-retries with the issued ticket.
  await bashTool.execute(
    "s3",
    { host: "host-b", command: "echo two" },
    undefined,
    undefined,
    makeCtx("sess-1", "拒绝"),
  );
  assert.equal(selectPrompts.length, 2);

  // A different session still prompts.
  await assert.rejects(
    bashTool.execute("s4", { host: "host-b", command: "echo three" }, undefined, undefined, makeCtx("sess-2", "拒绝")),
    /PEER_APPROVAL_DENIED/,
  );
  assert.equal(selectPrompts.length, 3);

  // PEER_SHELL_DISABLED clears the remembered entry so re-enabling prompts again.
  shellDisabled = true;
  await assert.rejects(
    bashTool.execute("s5", { host: "host-b", command: "echo four" }, undefined, undefined, makeCtx("sess-1", "拒绝")),
    /PEER_SHELL_DISABLED/,
  );
  shellDisabled = false;
  await assert.rejects(
    bashTool.execute("s6", { host: "host-b", command: "echo five" }, undefined, undefined, makeCtx("sess-1", "拒绝")),
    /PEER_APPROVAL_DENIED/,
  );
  assert.equal(selectPrompts.length, 4);
});
