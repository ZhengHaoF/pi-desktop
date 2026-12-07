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
import { withPeerHostRouting } from "./peer-tools.ts";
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
