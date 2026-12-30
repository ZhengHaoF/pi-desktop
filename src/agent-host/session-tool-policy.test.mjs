import { importTestBundle } from "#test-bundle";
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { MessageChannel } from "node:worker_threads";
import { createRpcClient, createRpcServer } from "../contract/rpc.ts";
import { createDeferred } from "#test-timing";
import {
  SessionManager,
  SettingsManager,
  createAgentSessionServices,
  createAgentSessionFromServices,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getModel } from "@earendil-works/pi-ai/compat";
const {
  SessionToolPolicy,
  withExtensionTools,
  setAgentSessionSource,
  sessionOrchestrationExtensions,
  AgentSessionWrapper,
  applySessionToolCommand,
  DesktopSessionToolStore,
} = await importTestBundle("session-tool-policy", {
  packages: "external",
  stdin: {
    contents:
      'export {SessionToolPolicy} from "./session-tool-policy.ts"; export {withExtensionTools} from "./tool-activation.ts"; export {setAgentSessionSource} from "./session-source.ts"; export {sessionOrchestrationExtensions} from "./session-orchestration.ts"; export {AgentSessionWrapper} from "./rpc-manager.ts"; export {applySessionToolCommand} from "./session-tool-settings.ts"; export {DesktopSessionToolStore} from "./session-tool-store.ts";',
    resolveDir: import.meta.dirname,
    loader: "ts",
  },
});

test("1.2.0 tools remain host-callable while tool-list and permission RPCs expose only cloneable metadata", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-120-tool-wire-"));
  const services = await createAgentSessionServices({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
    resourceLoaderOptions: {
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: sessionOrchestrationExtensions(() => undefined),
    },
  });
  const manager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    excludeTools: ["powershell"],
  });
  setAgentSessionSource(manager, "local");
  const policy = new SessionToolPolicy(manager, ["read", "codemode", "tool_search"]);
  policy.bind(session);
  const wrapper = new AgentSessionWrapper(
    session,
    ["read", "codemode", "tool_search"],
    () => {},
    undefined,
    undefined,
    policy,
  );
  const store = new DesktopSessionToolStore(path.join(cwd, "session-tools.json"));
  const { port1, port2 } = new MessageChannel();
  const server = createRpcServer();
  server.attachPort(port1);
  const client = createRpcClient(port2);
  server.handle({
    "agent.command": ({ command }) =>
      command.type === "get_tools"
        ? wrapper.send(command)
        : applySessionToolCommand(
            {
              sessionId: session.sessionId,
              session,
              policy,
              preferences: store,
              requested: ["read", "codemode", "tool_search"],
              apply(names) {
                policy.setRequested(names);
                session.setActiveToolsByName(names);
              },
            },
            command,
          ),
  });
  t.after(() => {
    client.close();
    server.detachPort(port1);
    port1.close();
    port2.close();
    wrapper.destroy();
    session.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
  for (const phase of ["new", "reload"]) {
    if (phase === "reload") await session.reload();
    const original = session.getAllTools.bind(session);
    assert.equal(typeof original().find((tool) => tool.name === "codemode").reachesTools, "function");
    const spy = t.mock.method(session, "getAllTools", () =>
      original().map((tool) => ({
        ...tool,
        sourceInfo: { ...tool.sourceInfo, path: "/private/fixture-extension-do-not-send" },
        promptGuidelines: ["/private/fixture-extension-do-not-send"],
      })),
    );
    for (const active of [["read"], ["read", "codemode", "tool_search"]]) {
      session.setActiveToolsByName(active);
      for (const command of [
        { type: "get_tools" },
        { type: "set_execution_tools", toolNames: [] },
        { type: "set_orchestration_tools", toolNames: ["codemode"] },
      ]) {
        const result = await client.call("agent.command", { sessionId: session.sessionId, command });
        assert.ok(result.some((tool) => tool.name === "codemode"));
        assert.ok(!result.some((tool) => tool.name === "powershell"));
        assert.ok(!JSON.stringify(result).includes("fixture-extension-do-not-send"));
        for (const tool of result)
          for (const field of ["parameters", "sourceInfo", "promptGuidelines", "reachesTools"])
            assert.equal(Object.hasOwn(tool, field), false, `${phase}: ${field}`);
      }
    }
    spy.mock.restore();
  }
});

test("default declaration respects exposure and defaultActive while explicit tools remain selectable", () => {
  const tools = ["direct", "model-only", "deferred", "codemode", "hidden"].map((exposure) => ({
    name: exposure,
    exposure,
  }));
  tools.push({ name: "inactive", exposure: "direct" });
  const session = { getAllTools: () => tools, getToolDefinition: (name) => ({ defaultActive: name !== "inactive" }) };
  assert.deepEqual(withExtensionTools(session, ["read"]), ["read", "direct", "model-only"]);
  assert.deepEqual(withExtensionTools(session, ["read", "inactive"]), ["read", "inactive", "direct", "model-only"]);
  assert.deepEqual(withExtensionTools(session, []), []);
});

test("feedback tool is allowed only while enabled without changing the session tool grant", () => {
  const manager = {};
  const definitions = [
    { name: "read", exposure: "direct" },
    { name: "ai_feedback", exposure: "direct", defaultActive: false },
  ];
  let enabled = false;
  setAgentSessionSource(manager, "local");
  const policy = new SessionToolPolicy(manager, ["read"]);
  policy.setAiFeedbackEnabled(() => enabled);
  policy.bind({
    getActiveToolNames: () => ["read", "ai_feedback"],
    getAllTools: () => definitions,
    getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
  });
  assert.equal(policy.isAllowed("ai_feedback"), false);
  enabled = true;
  assert.equal(policy.isAllowed("ai_feedback"), true);
  assert.deepEqual(policy.getExecution(), undefined);
  policy.setRequested([]);
  assert.equal(policy.isAllowed("ai_feedback"), false);
});

test("MCP scoped authorization does not persist or revoke other Desktop tool capabilities", () => {
  const manager = {},
    definitions = [
      { name: "ordinary", exposure: "direct" },
      { name: "herdr_list", exposure: "direct" },
      { name: "mcp__fixture__echo", exposure: "deferred" },
      { name: "mcp__fixture__direct", exposure: "direct", defaultActive: true },
      { name: "codemode", exposure: "model-only", defaultActive: false },
    ];
  setAgentSessionSource(manager, "local");
  const policy = new SessionToolPolicy(manager);
  policy.bind({
    getActiveToolNames: () => ["ordinary", "herdr_list", "codemode", "mcp__fixture__direct"],
    getAllTools: () => definitions,
    getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
  });
  assert.equal(policy.isAllowed("herdr_list"), true);
  assert.equal(policy.isAllowed("mcp__fixture__echo"), false);
  assert.equal(policy.isAllowed("mcp__fixture__direct"), false);
  policy.setMcpExecution(["mcp__fixture__echo", "codemode"]);
  assert.equal(policy.isAllowed("ordinary"), true);
  assert.equal(policy.isAllowed("herdr_list"), true);
  assert.equal(policy.isAllowed("mcp__fixture__echo"), true);
  policy.setMcpExecution([]);
  assert.equal(policy.isAllowed("mcp__fixture__echo"), false);
  assert.equal(policy.isAllowed("ordinary"), true);
  policy.setRequested([]);
  assert.equal(policy.isAllowed("ordinary"), false);
  assert.equal(policy.isAllowed("herdr_list"), false);
});

test("MCP readiness and aliases never grant permission, and revocation is rechecked after waiting", async () => {
  const manager = {},
    name = "mcp__fixture__echo",
    entered = createDeferred(),
    ready = createDeferred();
  const tool = {
    name,
    description: "echo",
    exposure: "deferred",
    namespace: { name: "mcp__fixture", aliases: ["fixture"] },
  };
  const policy = new SessionToolPolicy(manager, ["read"]);
  setAgentSessionSource(manager, "local");
  policy.bind({
    getAllTools: () => [tool],
    getToolDefinition: () => tool,
    getActiveToolNames: () => ["read"],
    getCallableToolNames: () => [name],
  });
  assert.equal(policy.isAllowed(name), false);
  policy.setMcpExecution([name]);
  let hook;
  policy.extension().factory({
    on(event, callback) {
      if (event === "tool_call") hook = callback;
    },
  });
  policy.setMcpPreparation(async () => {
    entered.resolve();
    await ready.promise;
  });
  const pending = hook({ toolName: name, input: {}, toolCallId: "waiting" }, { hasUI: false });
  await entered.promise;
  policy.setMcpExecution([]);
  ready.resolve();
  assert.equal((await pending).block, true);
  policy.setRequested([]);
  policy.setMcpPreparation(async () => assert.fail("empty sessions must not prepare connections"));
  assert.equal((await hook({ toolName: name, input: {}, toolCallId: "empty" }, { hasUI: true })).block, true);
});

test("MCP confirmation that outlives a switch to a channel cannot authorize the call", async () => {
  const manager = {},
    name = "mcp__fixture__echo",
    entered = createDeferred(),
    approve = createDeferred();
  const tool = { name, description: "echo", exposure: "deferred" };
  const policy = new SessionToolPolicy(manager, ["read"]);
  setAgentSessionSource(manager, "local");
  policy.bind({ getAllTools: () => [tool], getToolDefinition: () => tool, getActiveToolNames: () => ["read"] });
  let hook;
  policy.extension().factory({
    on(event, callback) {
      if (event === "tool_call") hook = callback;
    },
  });
  policy.setMcpAuthorizer(async (_name, _input, _ctx, valid) => {
    entered.resolve();
    await approve.promise;
    assert.equal(valid(), false);
    return true;
  });
  const pending = hook({ toolName: name, input: {}, toolCallId: "approval" }, { hasUI: true });
  await entered.promise;
  setAgentSessionSource(manager, "channel");
  approve.resolve();
  assert.equal((await pending).block, true);
  assert.equal(policy.isAllowed(name), false);
});

test("local MCP orchestration can reach first-use approval while headless and empty sessions stay blocked", () => {
  const manager = {},
    tools = [
      { name: "codemode", exposure: "model-only" },
      { name: "tool_search", exposure: "model-only" },
      { name: "mcp__server__echo", exposure: "codemode" },
    ];
  const policy = new SessionToolPolicy(manager);
  policy.bind({
    getActiveToolNames: () => ["codemode", "tool_search"],
    getAllTools: () => tools,
    getToolDefinition: (name) => tools.find((tool) => tool.name === name),
  });
  setAgentSessionSource(manager, "local");
  assert.equal(policy.isAllowed("codemode"), true);
  assert.equal(policy.isAllowed("tool_search"), true);
  assert.equal(policy.isAllowed("mcp__server__echo"), false);
  setAgentSessionSource(manager, "channel");
  assert.equal(policy.isAllowed("codemode"), false);
  assert.equal(policy.isAllowed("tool_search"), false);
  setAgentSessionSource(manager, "local");
  policy.setRequested([]);
  assert.equal(policy.isAllowed("codemode"), false);
});

test("actual SDK nested calls respect grants, source changes, no-tools and immediate revocation", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pi-tool-policy-")),
    manager = SessionManager.inMemory(cwd);
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  setAgentSessionSource(manager, "local");
  const policy = new SessionToolPolicy(manager, ["read"]);
  let executed = 0;
  const services = await createAgentSessionServices({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }),
    resourceLoaderOptions: {
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [policy.extension()],
    },
  });
  const target = (name, exposure) => ({
    name,
    label: name,
    description: name,
    exposure,
    parameters: Type.Object({}),
    execute: async () => {
      executed++;
      return { content: [{ type: "text", text: "result" }], details: {} };
    },
  });
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    model: getModel("anthropic", "claude-sonnet-5-5"),
    customTools: [
      {
        name: "caller",
        label: "Caller",
        description: "Fixture caller",
        parameters: Type.Object({ target: Type.String() }),
        async execute(_id, params, _signal, _update, ctx) {
          const outcome = await ctx.executeTool(params.target, {});
          return { ...outcome.result, isError: outcome.isError };
        },
      },
      target("target", "deferred"),
      target("hidden_target", "hidden"),
      target("process_read", "direct"),
      target("herdr_agent_prompt", "direct"),
    ],
  });
  t.after(() => session.dispose());
  policy.bind(session);
  session.setActiveToolsByName(["read", "caller", "process_read", "herdr_agent_prompt"]);
  await session.bindExtensions({ mode: "rpc" });
  const model = session.model;
  session.agent.state.messages.push({
    role: "assistant",
    content: [{ type: "toolCall", id: "caller", name: "caller", arguments: {} }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: "toolUse",
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  const caller = session.agent.state.tools.find((tool) => tool.name === "caller");
  const call = (name) => caller.execute("caller", { target: name }, new globalThis.AbortController().signal);
  assert.ok(session.getCallableToolNames().includes("target"));
  assert.equal((await call("target")).isError, true);
  assert.equal(executed, 0);
  policy.setExecution(["target", "process_read", "herdr_agent_prompt"]);
  assert.equal((await call("target")).isError, false);
  assert.equal(executed, 1);
  setAgentSessionSource(manager, "channel");
  assert.equal((await call("process_read")).isError, true);
  assert.equal((await call("herdr_agent_prompt")).isError, true);
  policy.setExecution([]);
  assert.equal((await call("target")).isError, true);
  policy.setExecution(["target"]);
  policy.setRequested([]);
  assert.equal((await call("target")).isError, true);
  assert.equal((await call("hidden_target")).isError, true);
  assert.equal((await call("powershell")).isError, true);
  assert.equal(executed, 1);
  const state = policy.describe().find((tool) => tool.name === "target");
  assert.equal(state.active, false);
  assert.equal(state.callable, true);
  assert.equal(state.executionAllowed, false);
  assert.equal(
    policy.describe().some((tool) => tool.name === "hidden_target"),
    false,
  );
  policy.setRequested(["read"]);
  assert.equal(policy.isAllowed("caller"), true);
  assert.equal(policy.isAllowed("target"), false);
});

test("strict delegation blocks non-allowlisted tools before mcpAuthorizer while allowing read/search/web/coordination", async () => {
  const manager = {};
  setAgentSessionSource(manager, "local");
  const definitions = [
    "read",
    "bash",
    "powershell",
    "edit",
    "write",
    "grep",
    "find",
    "ls",
    "tool_history_get",
    "web_search",
    "web_fetch",
    "delegate_task",
    "ask_question",
    "todo_write",
    "goal_report",
    "ai_feedback",
    "codemode",
    "tool_search",
    "browser_navigate",
    "mcp__fixture__echo",
  ].map((name) => ({ name, exposure: "direct" }));
  let active = [
    "read",
    "bash",
    "edit",
    "write",
    "tool_history_get",
    "web_search",
    "web_fetch",
    "delegate_task",
    "ask_question",
    "todo_write",
    "goal_report",
    "ai_feedback",
    "codemode",
    "tool_search",
    "browser_navigate",
  ];
  let strict = true;
  let authorizerCalls = 0;
  let prepareCalls = 0;
  const policy = new SessionToolPolicy(manager, ["read", "bash", "edit", "write"]);
  policy.setMultiAgentEnabled(() => true);
  policy.setAiFeedbackEnabled(() => true);
  policy.setStrictDelegation(() => strict);
  policy.setAvailability((name) => name !== "find");
  policy.setMcpPreparation(async () => {
    prepareCalls += 1;
  });
  policy.setMcpAuthorizer(async () => {
    authorizerCalls += 1;
    return true;
  });
  policy.bind({
    getActiveToolNames: () => active,
    setActiveToolsByName: (next) => {
      active = [...next];
    },
    getAllTools: () => definitions,
    getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
  });

  // applyStrictReadTools hides non-allowlisted tools from Lead declarations and adds available grep/ls (not unavailable find)
  // while keeping Worker inheritance and original session preset grants intact.
  const allNames = new Set(definitions.map((tool) => tool.name));
  active = policy.applyStrictReadTools(active, allNames, true);
  assert.equal(active.includes("grep"), true);
  assert.equal(active.includes("ls"), true);
  assert.equal(active.includes("find"), false);
  for (const hidden of ["bash", "edit", "write", "codemode", "browser_navigate"]) {
    assert.equal(active.includes(hidden), false, `${hidden} should be hidden from Lead active tools`);
  }
  assert.equal(active.includes("tool_search"), true, "tool_search should stay visible on Lead AI in strict mode");
  const workerTools = policy.getWorkerInheritableTools(active);
  for (const inherited of ["read", "bash", "edit", "write", "grep", "ls", "browser_navigate"]) {
    assert.equal(workerTools.includes(inherited), true, `${inherited} should remain inheritable by Workers`);
  }
  // isAllowed() and describe() preserve the original session preset grants so UI presets are not corrupted.
  assert.equal(policy.isAllowed("bash"), true);
  assert.equal(policy.isAllowed("edit"), true);
  assert.equal(policy.isAllowed("grep"), false);
  const bashDesc = policy.describe().find((tool) => tool.name === "bash");
  assert.equal(bashDesc?.active, true);
  assert.equal(bashDesc?.executionAllowed, true);

  let toolCallHandler;
  policy.extension().factory({
    on: (ev, fn) => {
      if (ev === "tool_call") toolCallHandler = fn;
    },
  });
  const invoke = (toolName) =>
    toolCallHandler({ toolName, input: {}, toolCallId: `call-${toolName}` }, { hasUI: true });

  // Blocked tools must fail with STRICT_DELEGATION_ONLY before MCP preparation/authorizer.
  for (const name of ["bash", "powershell", "edit", "write", "codemode", "browser_navigate", "mcp__fixture__echo"]) {
    const res = await invoke(name);
    assert.equal(res?.block, true, `${name} should be blocked`);
    assert.match(res?.reason ?? "", /STRICT_DELEGATION_ONLY/);
  }
  assert.equal(authorizerCalls, 0);
  assert.equal(prepareCalls, 0);

  // Allowlisted read/search/web/coordination tools pass.
  for (const name of [
    "read",
    "grep",
    "ls",
    "tool_history_get",
    "web_search",
    "web_fetch",
    "tool_search",
    "delegate_task",
    "ask_question",
    "todo_write",
    "goal_report",
    "ai_feedback",
  ]) {
    const res = await invoke(name);
    assert.equal(res, undefined, `${name} should be allowed`);
  }

  // Unavailable strict read tool (find) is not granted.
  assert.equal((await invoke("find"))?.block, true);

  // Turning strict mode off removes only auto-added tools and restores hidden tools & direct execution.
  strict = false;
  active = policy.applyStrictReadTools(active, allNames, false);
  assert.equal(active.includes("grep"), false);
  assert.equal(active.includes("ls"), false);
  assert.equal(active.includes("read"), true);
  for (const restored of ["bash", "edit", "write", "codemode", "browser_navigate"]) {
    assert.equal(active.includes(restored), true, `${restored} should be restored when strict mode turns off`);
  }
  assert.equal(await invoke("bash"), undefined);

  // Empty/no-tools sessions never activate strict delegation or grant read tools.
  strict = true;
  policy.setRequested([]);
  assert.equal(policy.isStrictDelegationActive(), false);
  assert.deepEqual(policy.applyStrictReadTools([], allNames, true), []);
});

test("globally disabled tools are denied immediately while other grants stay intact", () => {
  const manager = {};
  const definitions = [
    { name: "read", exposure: "direct" },
    { name: "bash", exposure: "direct" },
    { name: "edit", exposure: "direct" },
  ];
  let disabled = [];
  setAgentSessionSource(manager, "local");
  const policy = new SessionToolPolicy(manager, ["read", "bash", "edit"]);
  policy.setGlobalDisabledTools(() => disabled);
  policy.bind({
    getActiveToolNames: () => ["read", "bash", "edit"],
    getAllTools: () => definitions,
    getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
  });
  assert.equal(policy.isAllowed("bash"), true);
  disabled = ["bash"];
  assert.equal(policy.isAllowed("bash"), false);
  assert.equal(policy.isAllowed("read"), true);
  // describe() keeps the session grant visible but reports execution denied.
  const bash = policy.describe().find((tool) => tool.name === "bash");
  assert.equal(bash.active, true);
  assert.equal(bash.executionAllowed, false);
  // Re-enabling takes effect on the very next check, no rebind needed.
  disabled = [];
  assert.equal(policy.isAllowed("bash"), true);
  // The no-tools invariant still wins over an empty deny list.
  policy.setRequested([]);
  assert.equal(policy.isAllowed("read"), false);
  // An unreadable deny list fails closed instead of throwing into tool execution.
  disabled = null;
  policy.setGlobalDisabledTools(() => {
    throw new Error("corrupt tool-permissions.json");
  });
  assert.equal(policy.isAllowed("read"), false);
  assert.equal(policy.isGloballyDisabled("read"), true);
  policy.setRequested(["read", "bash", "edit"]);
  policy.setGlobalDisabledTools(() => []);
  assert.equal(policy.isAllowed("bash"), true);
  // Without a wired reader the policy behaves exactly as before (allow-all deny list).
  const unwired = new SessionToolPolicy(manager, ["read"]);
  unwired.bind({
    getActiveToolNames: () => ["read"],
    getAllTools: () => definitions,
    getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
  });
  assert.equal(unwired.isAllowed("read"), true);
});

test("global deny trumps MCP grants and feature gates; channel exclusions are preserved", async () => {
  const manager = {};
  const definitions = [
    { name: "read", exposure: "direct" },
    { name: "ai_feedback", exposure: "direct", defaultActive: false },
    { name: "delegate_task", exposure: "direct", defaultActive: false },
    { name: "herdr_list", exposure: "direct" },
    { name: "process_read", exposure: "direct" },
    { name: "static_serve_start", exposure: "direct" },
    { name: "mcp__fixture__echo", exposure: "deferred" },
    { name: "web_search", exposure: "direct" },
  ];
  let disabled = [];
  let authorizerCalls = 0;
  setAgentSessionSource(manager, "local");
  const policy = new SessionToolPolicy(manager, ["read"]);
  policy.setGlobalDisabledTools(() => disabled);
  policy.setAiFeedbackEnabled(() => true);
  policy.setMultiAgentEnabled(() => true);
  policy.setMcpGrantGuard(() => true);
  policy.setMcpAuthorizer(async () => {
    authorizerCalls += 1;
    return true;
  });
  policy.bind({
    getActiveToolNames: () => definitions.map((tool) => tool.name),
    getAllTools: () => definitions,
    getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
  });
  policy.setMcpExecution(["mcp__fixture__echo"]);
  // Existing gates pass on their own terms.
  assert.equal(policy.isAllowed("mcp__fixture__echo"), true);
  assert.equal(policy.isAllowed("ai_feedback"), true);
  assert.equal(policy.isAllowed("delegate_task"), true);
  assert.equal(policy.isAllowed("herdr_list"), true);
  // Global deny beats the MCP execution grant and both feature gates.
  disabled = ["mcp__fixture__echo", "ai_feedback", "delegate_task", "herdr_list"];
  assert.equal(policy.isAllowed("mcp__fixture__echo"), false);
  assert.equal(policy.isAllowed("ai_feedback"), false);
  assert.equal(policy.isAllowed("delegate_task"), false);
  assert.equal(policy.isAllowed("herdr_list"), false);
  assert.equal(policy.isAllowed("read"), true);
  // The extension hook blocks globally disabled MCP tools before any approval prompt.
  let toolCallHandler;
  policy.extension().factory({
    on: (ev, fn) => {
      if (ev === "tool_call") toolCallHandler = fn;
    },
  });
  const blocked = await toolCallHandler(
    { toolName: "mcp__fixture__echo", input: {}, toolCallId: "global-deny" },
    { hasUI: true },
  );
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /TOOL_PERMISSION_DENIED/);
  assert.equal(authorizerCalls, 0);
  // Channel source still excludes herdr/process/static tools regardless of the deny list,
  // and an empty (default-none) channel selection still allows nothing.
  disabled = [];
  setAgentSessionSource(manager, "channel");
  assert.equal(policy.isAllowed("herdr_list"), false);
  assert.equal(policy.isAllowed("process_read"), false);
  assert.equal(policy.isAllowed("static_serve_start"), false);
  policy.setRequested([]);
  for (const name of ["read", "herdr_list", "mcp__fixture__echo", "web_search"]) {
    assert.equal(policy.isAllowed(name), false, name);
  }
});

test("strict delegation neither auto-adds nor allows globally disabled read tools", async () => {
  const manager = {};
  setAgentSessionSource(manager, "local");
  const definitions = ["read", "bash", "grep", "find", "ls"].map((name) => ({ name, exposure: "direct" }));
  let active = ["read", "bash"];
  let disabled = ["grep"];
  const policy = new SessionToolPolicy(manager, ["read", "bash"]);
  policy.setGlobalDisabledTools(() => disabled);
  policy.setStrictDelegation(() => true);
  policy.bind({
    getActiveToolNames: () => active,
    setActiveToolsByName: (next) => {
      active = [...next];
    },
    getAllTools: () => definitions,
    getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
  });
  const allNames = new Set(definitions.map((tool) => tool.name));
  active = policy.applyStrictReadTools(active, allNames, true);
  assert.equal(active.includes("grep"), false, "globally disabled grep must not be auto-added");
  assert.equal(active.includes("find"), true);
  assert.equal(active.includes("bash"), false, "bash stays hidden from the strict Lead");
  let toolCallHandler;
  policy.extension().factory({
    on: (ev, fn) => {
      if (ev === "tool_call") toolCallHandler = fn;
    },
  });
  const invoke = (toolName) =>
    toolCallHandler({ toolName, input: {}, toolCallId: `call-${toolName}` }, { hasUI: true });
  const grepBlock = await invoke("grep");
  assert.equal(grepBlock?.block, true);
  assert.match(grepBlock?.reason ?? "", /TOOL_PERMISSION_DENIED/);
  const bashBlock = await invoke("bash");
  assert.equal(bashBlock?.block, true);
  assert.match(bashBlock?.reason ?? "", /STRICT_DELEGATION_ONLY/);
  // Clearing the deny list restores the strict read-tool behaviour.
  disabled = [];
  active = policy.applyStrictReadTools(active, allNames, true);
  assert.equal(active.includes("grep"), true);
  active = [...active, "grep"];
  assert.equal(await invoke("grep"), undefined);
});

test("syncDesktopToolActivation hides globally disabled tools from declarations and restores them on re-enable", () => {
  const manager = {};
  setAgentSessionSource(manager, "local");
  const names = ["read", "grep", "bash", "web_search", "process_read", "static_serve_start", "codemode", "tool_search"];
  const definitions = names.map((name) => ({ name, exposure: "direct" }));
  let active = [...names];
  let disabled = [];
  const policy = new SessionToolPolicy(manager, [...names]);
  policy.setGlobalDisabledTools(() => disabled);
  const inner = {
    sessionId: "fixture-global-declarations",
    getActiveToolNames: () => [...active],
    setActiveToolsByName: (next) => {
      active = [...next];
    },
    getAllTools: () => definitions,
    getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
  };
  policy.bind(inner);
  const wrapper = new AgentSessionWrapper(inner, [...names], () => {}, undefined, undefined, policy);

  wrapper.syncDesktopToolActivation();
  assert.deepEqual(new Set(active), new Set(names));

  // Disabling hides core, process, static-hosting and orchestration tools alike.
  disabled = ["grep", "process_read", "static_serve_start", "codemode"];
  wrapper.syncDesktopToolActivation();
  for (const hidden of disabled) assert.equal(active.includes(hidden), false, `${hidden} should be hidden`);
  for (const visible of ["read", "bash", "web_search", "tool_search"])
    assert.equal(active.includes(visible), true, `${visible} should stay visible`);
  // Execution-time deny remains as defense-in-depth, and the session selection is untouched.
  assert.equal(policy.isAllowed("grep"), false);
  assert.equal(policy.isAllowed("read"), true);

  // Re-enabling restores every stashed tool even though getActiveToolNames() no longer listed them.
  disabled = [];
  wrapper.syncDesktopToolActivation();
  assert.deepEqual(new Set(active), new Set(names));
  assert.equal(policy.isAllowed("grep"), true);

  // A set_tools selection arriving while a tool is globally disabled keeps that tool in the
  // selection record (here: requested) without declaring it, and re-enable brings it back.
  disabled = ["bash"];
  policy.setRequested([...names]);
  active = [...names];
  wrapper.syncDesktopToolActivation();
  assert.equal(active.includes("bash"), false);
  disabled = [];
  wrapper.syncDesktopToolActivation();
  assert.equal(active.includes("bash"), true);
  assert.equal(policy.isAllowed("bash"), true);
});

test("global hide/restore composes with strict delegation toggling", () => {
  const manager = {};
  setAgentSessionSource(manager, "local");
  const names = ["read", "bash", "web_search", "grep", "find", "ls"];
  const definitions = names.map((name) => ({ name, exposure: "direct" }));
  let active = ["read", "bash", "web_search"];
  let disabled = [];
  let strict = false;
  const policy = new SessionToolPolicy(manager, ["read", "bash", "web_search"]);
  policy.setGlobalDisabledTools(() => disabled);
  policy.setStrictDelegation(() => strict);
  const inner = {
    sessionId: "fixture-global-strict",
    getActiveToolNames: () => [...active],
    setActiveToolsByName: (next) => {
      active = [...next];
    },
    getAllTools: () => definitions,
    getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
  };
  policy.bind(inner);
  const wrapper = new AgentSessionWrapper(
    inner,
    ["read", "bash", "web_search"],
    () => {},
    undefined,
    undefined,
    policy,
  );

  wrapper.syncDesktopToolActivation();
  assert.deepEqual(new Set(active), new Set(["read", "bash", "web_search"]));

  // Strict ON: bash is strict-hidden, grep/find/ls are auto-added read tools.
  strict = true;
  wrapper.syncDesktopToolActivation();
  assert.equal(active.includes("bash"), false);
  assert.equal(active.includes("grep"), true);

  // Globally disabling bash (strict-hidden) and grep (auto-added) hides both from declarations.
  disabled = ["bash", "grep"];
  wrapper.syncDesktopToolActivation();
  assert.equal(active.includes("bash"), false);
  assert.equal(active.includes("grep"), false);
  assert.equal(active.includes("find"), true);

  // Strict OFF must not restore the globally disabled bash, and auto-added tools drop out.
  strict = false;
  wrapper.syncDesktopToolActivation();
  assert.deepEqual(new Set(active), new Set(["read", "web_search"]));

  // Re-enabling restores the requested bash; grep was only ever strict auto-added, so it stays gone.
  disabled = [];
  wrapper.syncDesktopToolActivation();
  assert.equal(active.includes("bash"), true);
  assert.equal(active.includes("grep"), false);
  assert.equal(active.includes("find"), false);

  // Turning strict back ON re-adds grep and re-hides bash; turning it OFF restores bash again.
  strict = true;
  wrapper.syncDesktopToolActivation();
  assert.equal(active.includes("grep"), true);
  assert.equal(active.includes("bash"), false);
  strict = false;
  wrapper.syncDesktopToolActivation();
  assert.equal(active.includes("bash"), true);
  assert.equal(active.includes("grep"), false);
});

test("dynamically recomputed herdr/browser tools are hidden while disabled and return via recomputation", () => {
  const manager = {};
  setAgentSessionSource(manager, "local");
  const names = ["read", "herdr_list", "herdr_agent_prompt", "browser_navigate"];
  const definitions = names.map((name) => ({ name, exposure: "direct" }));
  let disabled = ["herdr_list", "herdr_agent_prompt", "browser_navigate"];
  const policy = new SessionToolPolicy(manager, [...names]);
  policy.setGlobalDisabledTools(() => disabled);
  policy.bind({
    getActiveToolNames: () => [...names],
    getAllTools: () => definitions,
    getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
  });
  const allNames = new Set(names);
  // The rpc-manager recomputes browser/herdr tools from their runtimes on every sync and
  // passes them through this reconciler, which must filter them while disabled...
  let active = policy.applyStrictReadTools([...names], allNames, false);
  assert.deepEqual(active, ["read"]);
  // ...and keep them when the runtime recomputes them after re-enable.
  disabled = [];
  active = policy.applyStrictReadTools([...names], allNames, false);
  assert.deepEqual(new Set(active), new Set(names));
  // Workers never inherit a globally disabled tool, even if the Lead still lists it.
  disabled = ["herdr_list"];
  assert.deepEqual(policy.getWorkerInheritableTools(["read", "herdr_list"]), ["read"]);
});
