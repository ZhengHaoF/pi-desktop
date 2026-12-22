import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createProjectExecutionContext } from "./project-execution-context.ts";

function fixture(t) {
  const base = mkdtempSync(path.join(tmpdir(), "pi-project-context-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const main = path.join(base, "frontend");
  const other = path.join(base, "backend");
  const agentDir = path.join(base, "agent");
  for (const directory of [main, other, agentDir]) mkdirSync(directory);
  const context = createProjectExecutionContext({
    cwd: main,
    agentDir,
    folders: [
      { id: "front", name: "Frontend", path: main },
      { id: "back", name: "Backend", path: other },
    ],
  });
  return { base, main, other, agentDir, context };
}
function fileTools(cwd) {
  return [createReadToolDefinition(cwd), createWriteToolDefinition(cwd), createEditToolDefinition(cwd)];
}
function execute(tools, name, args) {
  return tools
    .find((tool) => tool.name === name)
    .execute("call", args, undefined, undefined, {
      cwd: "must-not-override-selected-cwd",
      sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined },
    });
}
function hooks(context) {
  const handlers = new Map();
  context.extension.factory({ on: (event, handler) => handlers.set(event, handler) });
  return handlers;
}

test("read/write/edit use selected project cwd and keep the original default cwd", async (t) => {
  const { main, other, context } = fixture(t);
  const tools = context.adaptTools(fileTools(main), fileTools);
  await execute(tools, "write", { path: "same.txt", content: "front" });
  await execute(tools, "write", { cwd: other, path: "same.txt", content: "back" });
  await execute(tools, "edit", { cwd: other, path: "same.txt", edits: [{ oldText: "back", newText: "edited" }] });
  assert.equal(readFileSync(path.join(main, "same.txt"), "utf8"), "front");
  assert.equal(readFileSync(path.join(other, "same.txt"), "utf8"), "edited");
  assert.match((await execute(tools, "read", { cwd: other, path: "same.txt" })).content[0].text, /edited/);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["read", "write", "edit"],
  );
  assert.equal(tools[0].parameters.properties.cwd.type, "string");
  assert.ok(!tools[0].parameters.required.includes("cwd"));
});

test("bash uses explicit cwd through the original shell operations", async (t) => {
  const { main, other, context } = fixture(t);
  const calls = [];
  const make = (cwd) => [
    createBashToolDefinition(cwd, {
      operations: {
        exec: async (command, executionCwd, options) => {
          calls.push({ command, cwd: executionCwd });
          options.onData(Buffer.from(executionCwd));
          return { exitCode: 0 };
        },
      },
    }),
  ];
  const tools = context.adaptTools(make(main), make);
  assert.match((await execute(tools, "bash", { command: "pwd", cwd: other })).content[0].text, /backend/);
  await execute(tools, "bash", { command: "pwd" });
  assert.deepEqual(calls, [
    { command: "pwd", cwd: other },
    { command: "pwd", cwd: main },
  ]);
});

test("wrappers preserve approval failures, SDK context, updates and abort signals", async (t) => {
  const { main, other, context } = fixture(t);
  const signal = new globalThis.AbortController().signal;
  const update = () => {};
  const sdkContext = { permission: "denied", cwd: main };
  let received;
  const make = (cwd) => [
    {
      name: "write",
      label: "Write",
      description: "Write",
      parameters: { type: "object", properties: {} },
      execute: async (...args) => {
        received = { cwd, args };
        throw new Error("approval denied");
      },
    },
  ];
  const tools = context.adaptTools(make(main), make);
  await assert.rejects(
    tools[0].execute("id", { cwd: other, path: "x" }, signal, update, sdkContext),
    /approval denied/,
  );
  assert.equal(received.cwd, other);
  assert.deepEqual(received.args, ["id", { path: "x" }, signal, update, { ...sdkContext, cwd: other }]);
  assert.equal(sdkContext.cwd, main);
});

test("invalid and removed tool cwd fail without fallback or changing the session cwd", async (t) => {
  const { main, other, base, context } = fixture(t);
  const tools = context.adaptTools(fileTools(main), fileTools);
  for (const cwd of ["backend", path.join(base, "backend-copy"), null, 42]) {
    await assert.rejects(execute(tools, "write", { cwd, path: "bad.txt", content: "bad" }), /cwd|directory/i);
  }
  // An existing directory outside the project roots is a valid execution cwd;
  // it only changes where the tool runs, not which session permission applies.
  await execute(tools, "write", { cwd: base, path: "outside.txt", content: "outside" });
  assert.equal(readFileSync(path.join(base, "outside.txt"), "utf8"), "outside");
  rmSync(other, { recursive: true });
  await assert.rejects(execute(tools, "write", { cwd: other, path: "bad.txt", content: "bad" }), /directory|ENOENT/i);
  assert.equal(context.cwd, main);
});

test("root instructions have directory scopes; user rules and primary configuration stay intact", (t) => {
  const { main, other, agentDir, context } = fixture(t);
  writeFileSync(path.join(main, "AGENTS.md"), "Only frontend conventions");
  writeFileSync(path.join(other, "AGENTS.md"), "Only backend conventions");
  mkdirSync(path.join(other, ".pi"));
  writeFileSync(path.join(other, ".pi", "settings.json"), "invalid JSON: must never be loaded");
  const global = { path: path.join(agentDir, "AGENTS.md"), content: "User global instructions" };
  const result = context.contextFilesOverride({
    contextFiles: [global, { path: path.join(main, "AGENTS.md"), content: "Only frontend conventions" }],
  });
  assert.equal(result.contextFiles[0], global);
  assert.equal(result.contextFiles.length, 3);
  for (const [directory, text] of [
    [main, "Only frontend"],
    [other, "Only backend"],
  ]) {
    const file = result.contextFiles.find((entry) => entry.path === path.join(directory, "AGENTS.md"));
    assert.match(file.content, /apply only/i);
    assert.ok(file.content.includes(directory));
    assert.ok(file.content.includes(text));
  }
  assert.deepEqual(context.contextFilesOverride(result), result);
});

test("nested AGENTS are disclosed before the first mutation and do not reach siblings", async (t) => {
  const { main, other, context } = fixture(t);
  const nested = path.join(other, "service");
  mkdirSync(nested);
  writeFileSync(path.join(nested, "AGENTS.md"), "Nested service conventions");
  context.contextFilesOverride({ contextFiles: [] });
  const guard = hooks(context).get("tool_call");
  const event = { toolName: "write", input: { cwd: other, path: "service/new.txt", content: "x" } };
  const blocked = await guard(event, {});
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /^TOOL_CALL_BLOCKED \(command\/tool not executed\):/);
  assert.match(blocked.reason, /Nested service conventions/);
  assert.ok(blocked.reason.includes(nested));
  assert.equal(await guard(event, {}), undefined);
  assert.equal(await guard({ ...event, input: { cwd: main, path: "service/new.txt" } }, {}), undefined);
  writeFileSync(path.join(nested, "AGENTS.md"), "Updated nested conventions");
  assert.match((await guard(event, {})).reason, /Updated nested conventions/);
  // Normal new turns keep already-disclosed rules instead of re-blocking every turn.
  const beforeAgentStart = hooks(context).get("before_agent_start");
  await beforeAgentStart({ systemPrompt: "Base prompt" }, {});
  assert.equal(await guard(event, {}), undefined);
  // Compaction or branch switching resets back to startup prompt rules.
  const onCompact = hooks(context).get("session_compact");
  await onCompact({}, {});
  assert.match((await guard(event, {})).reason, /Updated nested conventions/);
});

test("session/worktree cwd stays distinct from primary; unknown historical cwd falls back to primary", async (t) => {
  const { base, main, other, agentDir } = fixture(t);
  const worktree = path.join(base, "worktree");
  mkdirSync(worktree);
  const folders = [
    { id: "other", path: other },
    { id: "main", path: main },
    { id: "worktree", path: worktree },
  ];
  const context = createProjectExecutionContext({ cwd: worktree, agentDir, primaryFolderId: "main", folders });
  assert.equal(context.resolveCwd(), worktree);
  assert.equal(context.resolveCwd(other), other);
  assert.equal(context.resolveCwd(base), main);
  assert.equal(context.resolveCwd("unknown"), main);
  const unknown = createProjectExecutionContext({ cwd: base, agentDir, primaryFolderId: "main", folders });
  assert.equal(unknown.cwd, main);
  const firstPrimary = createProjectExecutionContext({ cwd: base, agentDir, folders });
  assert.equal(firstPrimary.cwd, other);
  const handler = hooks(context).get("before_agent_start");
  const first = await handler({ systemPrompt: "Base prompt" }, {});
  const second = await handler({ systemPrompt: first.systemPrompt }, {});
  assert.equal(second.systemPrompt, first.systemPrompt);
  assert.ok(first.systemPrompt.includes(worktree));
  assert.ok(first.systemPrompt.includes(main));
  assert.ok(first.systemPrompt.includes(other));
  assert.match(first.systemPrompt, /permissions/i);
});

test("the project brief names both hosts and roles in a multi-machine project", async (t) => {
  const { base, main, agentDir } = fixture(t);
  const context = createProjectExecutionContext({
    cwd: main,
    agentDir,
    primaryFolderId: "front",
    selfHostId: "host-a",
    hostLabels: { "host-a": "PC-A", "host-b": "PC-B" },
    folders: [
      { id: "front", path: main, label: "frontend", role: "frontend" },
      { id: "back", path: path.join(base, "backend-machine"), hostId: "host-b", label: "backend", role: "backend" },
    ],
  });
  const prompt = (await hooks(context).get("before_agent_start")({ systemPrompt: "Base" }, {})).systemPrompt;
  assert.match(prompt, /Multi-machine project/);
  assert.match(prompt, /this session runs on PC-A \(host-a\)/);
  assert.match(prompt, /frontend \[frontend\]:/);
  assert.match(prompt, /backend \[backend\]:/);
  assert.match(prompt, /on PC-B \[host-b\]; pass host="host-b"/);
});

test("remote-only project context uses anchor cwd, keeps POSIX remote paths verbatim, and guards selfHostId", async (t) => {
  const { base, agentDir } = fixture(t);
  const anchor = path.join(base, "remote-anchor");
  mkdirSync(anchor);
  const context = createProjectExecutionContext({
    cwd: anchor,
    agentDir,
    primaryFolderId: "srv",
    selfHostId: "host-a",
    hostLabels: { "host-a": "PC-A", "host-b": "Cloud-B" },
    folders: [{ id: "srv", path: "/srv/backend", hostId: "host-b", label: "server", role: "backend" }],
  });
  assert.equal(context.remoteOnly, true);
  assert.deepEqual(context.defaultRemoteTarget, { hostId: "host-b", cwd: "/srv/backend" });
  assert.equal(context.resolveCwd(base), anchor);

  const prompt = (await hooks(context).get("before_agent_start")({ systemPrompt: "Base" }, {})).systemPrompt;
  assert.match(prompt, /Remote-only project/);
  assert.match(prompt, /empty session anchor/);
  assert.match(prompt, /\/srv\/backend/);

  const passthrough = fileTools(anchor);
  assert.deepEqual(context.adaptTools(passthrough, fileTools), passthrough);

  const guard = hooks(context).get("tool_call");
  assert.equal(await guard({ toolName: "read", input: { path: "package.json" } }, {}), undefined);
  const blocked = await guard({ toolName: "read", input: { host: "host-a", path: "package.json" } }, {});
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /remote-only project/i);
});

test("remote root AGENTS.md files load asynchronously and inject scoped context files", async (t) => {
  const base = mkdtempSync(path.join(tmpdir(), "pi-remote-context-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const localRoot = path.join(base, "frontend");
  const agentDir = path.join(base, "agent");
  mkdirSync(localRoot);
  mkdirSync(agentDir);

  const context = createProjectExecutionContext({
    cwd: localRoot,
    agentDir,
    folders: [
      { id: "front", name: "Frontend", path: localRoot },
      { id: "srv", name: "Server", path: "/srv/app", hostId: "host-b" },
      { id: "down", name: "Down", path: "/srv/down", hostId: "host-c" },
    ],
  });

  const peerRequests = [];
  const fakePeer = {
    async request(hostId, method, params) {
      peerRequests.push({ hostId, method, params });
      if (hostId === "host-b") {
        return {
          ok: true,
          result: { content: "# Remote Server AGENTS\nFollow API conventions.\n", truncated: false },
        };
      }
      return { ok: false, error: { code: "PEER_OFFLINE", message: "offline" } };
    },
  };

  await context.loadRemoteContextFiles(fakePeer);
  assert.equal(peerRequests.length, 2);
  assert.deepEqual(
    peerRequests.map((entry) => entry.params.path),
    ["/srv/app/AGENTS.md", "/srv/down/AGENTS.md"],
  );

  const baseFiles = [{ path: path.join(localRoot, "AGENTS.md"), content: "# Local AGENTS" }];
  const overridden = context.contextFilesOverride({ contextFiles: baseFiles }).contextFiles;
  assert.equal(overridden.length, 2);
  assert.match(overridden[0].content, /# Local AGENTS/);
  assert.match(overridden[1].path, /^\[host-b\]\/srv\/app\/AGENTS\.md$/);
  assert.match(overridden[1].content, /\/srv\/app \(on host-b\)/);
  assert.match(overridden[1].content, /# Remote Server AGENTS/);
});

test("root AGENTS changes disclose once across normal turns and ignore Windows drive-case drift", async (t) => {
  const { main, context } = fixture(t);
  writeFileSync(path.join(main, "AGENTS.md"), "Initial root instructions");
  context.contextFilesOverride({ contextFiles: [] });

  const allHooks = hooks(context);
  const guard = allHooks.get("tool_call");
  const beforeAgentStart = allHooks.get("before_agent_start");
  const onTree = allHooks.get("session_tree");

  const flippedDriveCwd =
    process.platform === "win32" && /^[a-z]:/i.test(main)
      ? (main[0] === main[0].toLowerCase() ? main[0].toUpperCase() : main[0].toLowerCase()) + main.slice(1)
      : main;

  assert.equal(
    await guard({ toolName: "bash", input: { cwd: flippedDriveCwd, command: "git status" } }, {}),
    undefined,
  );

  writeFileSync(path.join(main, "AGENTS.md"), "Updated root instructions");
  const blocked = await guard({ toolName: "bash", input: { cwd: main, command: "git diff" } }, {});
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /^TOOL_CALL_BLOCKED \(command\/tool not executed\):/);
  assert.match(blocked.reason, /Updated root instructions/);

  assert.equal(await guard({ toolName: "bash", input: { cwd: main, command: "git diff" } }, {}), undefined);
  await beforeAgentStart({ systemPrompt: "Base" }, {});
  assert.equal(await guard({ toolName: "bash", input: { cwd: flippedDriveCwd, command: "git diff" } }, {}), undefined);

  await onTree({}, {});
  const afterTree = await guard({ toolName: "bash", input: { cwd: main, command: "git diff" } }, {});
  assert.equal(afterTree.block, true);
  assert.match(afterTree.reason, /Updated root instructions/);
});
