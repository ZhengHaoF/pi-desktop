import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import * as ai from "@earendil-works/pi-ai";
import { SessionManager, createAgentSessionServices } from "@earendil-works/pi-coding-agent";
import { importTestBundle } from "#test-bundle";

const {
  readMultiAgentSettings,
  saveMultiAgentSettings,
  readSessionMultiAgentConfig,
  SessionPromptPolicy,
  SessionToolPolicy,
  WorkerSessionRunner,
  parseWorkerHandoff,
  formatReportForLead,
  createSdkWorkerHandle,
  createMultiAgentExtension,
  formatMultiAgentPromptSection,
  DELEGATE_TASK_TOOL_NAME,
  MULTI_AGENT_CUSTOM_TYPE,
  setAgentSessionSource,
  ToolchainRuntime,
  WORKER_STOP_BUDGET_MS,
  WORKER_STOP_TIMING,
  DEFAULT_SESSION_STOP_TIMING,
  toolPermissionPreferences,
} = await importTestBundle("multi-agent-mode", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: `
      export { readMultiAgentSettings, saveMultiAgentSettings } from "./model-settings-store.ts";
      export { formatMultiAgentPromptSection, readSessionMultiAgentConfig } from "./multi-agent-state.ts";
      export { SessionPromptPolicy } from "./session-prompt-policy.ts";
      export { SessionToolPolicy } from "./session-tool-policy.ts";
      export { setAgentSessionSource } from "./session-source.ts";
      export { ToolchainRuntime } from "./toolchain-runtime.ts";
      export { WorkerSessionRunner, parseWorkerHandoff, createSdkWorkerHandle, WORKER_STOP_BUDGET_MS, WORKER_STOP_TIMING } from "./worker-session-runner.ts";
      export { DEFAULT_SESSION_STOP_TIMING } from "./session-tool-cancellation.ts";
      export { toolPermissionPreferences } from "./tool-permission-settings.ts";
      export { createMultiAgentExtension, formatReportForLead } from "./multi-agent-mode.ts";
      export { DELEGATE_TASK_TOOL_NAME, MULTI_AGENT_CUSTOM_TYPE } from "../shared/multi-agent.ts";
    `,
  },
});

// WorkerSessionRunner now persists index.json under desktopDataRoot(); isolate the whole
// file in a temp PI_DESKTOP_USER_DATA so no test writes to the real user data directory.
// Individual tests may further isolate via isolateDesktopDataRoot(t).
const fileUserDataRoot = mkdtempSync(path.join(tmpdir(), "pi-ma-user-data-"));
const fileUserDataPrevious = process.env.PI_DESKTOP_USER_DATA;
process.env.PI_DESKTOP_USER_DATA = fileUserDataRoot;
after(() => {
  if (fileUserDataPrevious === undefined) delete process.env.PI_DESKTOP_USER_DATA;
  else process.env.PI_DESKTOP_USER_DATA = fileUserDataPrevious;
  rmSync(fileUserDataRoot, { recursive: true, force: true });
});

const USAGE_SAMPLE = {
  input: 120,
  output: 45,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 165,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeFakeModelRegistry() {
  return {
    find: (provider, modelId) => ({ provider, id: modelId, name: modelId, api: "openai-responses" }),
  };
}

function makeFakeWorkerRunner(lastText) {
  return new WorkerSessionRunner(async () => ({
    async prompt() {},
    async abort() {},
    subscribe() {
      return () => {};
    },
    getLastAssistantText: () => lastText,
    async dispose() {},
  }));
}

function usageWithTokens(totalTokens) {
  return {
    input: totalTokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * Fake WorkerFactory whose handles report a real sessionFile on disk (like the SDK
 * factories do), so lazy-restore tests exercise the existsSync gate honestly.
 */
function makeSessionFileWorkerFactory() {
  const created = [];
  const prompts = [];
  const disposed = [];
  let activeResponse = '<handoff>{"status":"done","summary":"ok","changedFiles":[],"verification":"ok"}</handoff>';
  let usagePerPrompt = usageWithTokens(10);
  let handleCount = 0;
  const factory = async (params) => {
    created.push(params);
    handleCount += 1;
    const id = handleCount;
    const sessionFile =
      params.sessionFile ?? (params.sessionDir ? path.join(params.sessionDir, `fake-worker-${id}.jsonl`) : undefined);
    if (sessionFile && !params.sessionFile) {
      mkdirSync(path.dirname(sessionFile), { recursive: true });
      writeFileSync(sessionFile, "{}\n");
    }
    const listeners = new Set();
    return {
      async prompt(text) {
        prompts.push(text);
        for (const listener of listeners) {
          listener({
            type: "message_end",
            message: {
              role: "assistant",
              provider: "p1",
              model: "worker-1",
              usage: usagePerPrompt,
              content: [{ type: "text", text: "working" }],
            },
          });
        }
      },
      async abort() {},
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      getLastAssistantText: () => activeResponse,
      async dispose() {
        disposed.push(id);
      },
      getSessionFile: () => sessionFile,
    };
  };
  return {
    created,
    prompts,
    disposed,
    factory,
    setResponse: (value) => {
      activeResponse = value;
    },
    setUsage: (value) => {
      usagePerPrompt = value;
    },
  };
}

function persistedTaskInput(parentSessionId, extra = {}) {
  return {
    parentSessionId,
    parentSessionManager: SessionManager.inMemory(process.cwd()),
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config: {
      enabled: true,
      worker: { provider: "p1", modelId: "worker-a" },
      profileModels: { explorer: { provider: "p2", modelId: "cheap-1" } },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 3,
    },
    parentActiveTools: ["read", "bash"],
    parentProjectTrusted: true,
    title: "Persisted worker",
    task: "Do the work",
    ...extra,
  };
}

async function runFakeWorker(runner, parentSessionId) {
  const manager = SessionManager.inMemory(process.cwd());
  return runner.runTask({
    parentSessionId,
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config: {
      enabled: true,
      worker: { provider: "p1", modelId: "worker-1" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 1,
    },
    parentActiveTools: ["bash"],
    parentProjectTrusted: true,
    title: "Report spill",
    task: "Produce a report",
  });
}

function isolateDesktopDataRoot(t) {
  const userData = mkdtempSync(path.join(tmpdir(), "pi-ma-report-"));
  const previous = process.env.PI_DESKTOP_USER_DATA;
  process.env.PI_DESKTOP_USER_DATA = userData;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DESKTOP_USER_DATA;
    else process.env.PI_DESKTOP_USER_DATA = previous;
    rmSync(userData, { recursive: true, force: true });
  });
  return userData;
}

test("multi-agent settings store saves, clamps, and enforces optimistic concurrency", async (t) => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-store-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const initial = readMultiAgentSettings(agentDir);
  assert.equal(initial.config.enabled, false);
  assert.equal(initial.config.askPolicy, "relay");
  assert.equal(initial.config.maxReworkRounds, 2);

  await assert.rejects(
    () =>
      saveMultiAgentSettings(
        {
          enabled: true,
          askPolicy: "relay",
          autoRework: true,
          maxReworkRounds: 2,
        },
        initial.version,
        agentDir,
      ),
    /worker|invalid multi-agent/i,
  );

  const saved = await saveMultiAgentSettings(
    {
      enabled: true,
      lead: { provider: "opencode-go", modelId: "lead-model" },
      worker: { provider: "opencode-go", modelId: "worker-model" },
      askPolicy: "lead-decide",
      autoRework: true,
      maxReworkRounds: 4,
    },
    initial.version,
    agentDir,
  );
  assert.equal(saved.config.enabled, true);
  assert.equal(saved.config.maxReworkRounds, 4);
  assert.notEqual(saved.version, initial.version);

  const reread = readMultiAgentSettings(agentDir);
  assert.deepEqual(reread.config, saved.config);

  await assert.rejects(
    () => saveMultiAgentSettings({ ...saved.config, enabled: false }, initial.version, agentDir),
    /changed|reload/i,
  );
});

test("session custom entry overrides global multi-agent config and updates prompt policy", async (t) => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-state-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const initial = readMultiAgentSettings(agentDir);
  await saveMultiAgentSettings(
    {
      enabled: true,
      lead: { provider: "p1", modelId: "lead-a" },
      worker: { provider: "p1", modelId: "worker-a" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 3,
    },
    initial.version,
    agentDir,
  );

  const manager = SessionManager.inMemory(agentDir);
  assert.equal(readSessionMultiAgentConfig(manager, agentDir).worker?.modelId, "worker-a");

  manager.appendCustomEntry(MULTI_AGENT_CUSTOM_TYPE, {
    enabled: false,
    worker: { provider: "p2", modelId: "worker-b" },
    askPolicy: "lead-decide",
    autoRework: true,
    maxReworkRounds: 99, // clamped to MAX_REWORK_ROUNDS (10)
  });

  const resolved = readSessionMultiAgentConfig(manager, agentDir);
  assert.equal(resolved.enabled, false);
  assert.equal(resolved.worker?.modelId, "worker-b");
  assert.equal(resolved.maxReworkRounds, 10);

  const prompt = new SessionPromptPolicy(false);
  prompt.setMultiAgentSection("Active");
  assert.match(prompt.resolve("Base prompt"), /<pi-desktop-multi-agent>/);
  prompt.setMultiAgentSection(null);
  assert.doesNotMatch(prompt.resolve("Base prompt"), /<pi-desktop-multi-agent>/);
});

test("multi-agent prompt section routes by scenario pattern and profile catalog", () => {
  const base = {
    enabled: true,
    lead: { provider: "p1", modelId: "lead-a" },
    worker: { provider: "p1", modelId: "worker-a" },
    askPolicy: "relay",
    autoRework: true,
    maxReworkRounds: 3,
  };
  const section = formatMultiAgentPromptSection(base);
  assert.ok(section, "enabled config with a worker yields a prompt section");
  // Routing is by scenario pattern and profile, not numeric thresholds.
  assert.match(section, /Wide search \/ survey/);
  assert.match(section, /agent=explorer/);
  assert.match(section, /agent=tester/);
  assert.match(section, /agent=reviewer/);
  assert.match(section, /agent=worker \(the default\)/);
  assert.match(section, /Do the work yourself by default/);
  assert.match(section, /already started exploring yourself/);
  // Catalog lines resolve each profile's model from config (override or worker fallback).
  assert.match(section, /- explorer \(tools: read\/search\/bash\):.*Model: p1\/worker-a\./s);
  assert.match(
    formatMultiAgentPromptSection({ ...base, profileModels: { explorer: { provider: "p2", modelId: "cheap-1" } } }),
    /- explorer \(tools: read\/search\/bash\):.*Model: p2\/cheap-1\./s,
  );
  // Briefs must carry goals, criteria, and exact verification commands.
  assert.match(section, /concrete acceptance criteria/);
  assert.match(section, /exact verification commands/);
  // Ask/rework policies still flow through.
  assert.match(section, /call ask_question to get the user's decision/);
  assert.match(section, /up to 3 rework round\(s\)/);
  assert.match(formatMultiAgentPromptSection({ ...base, askPolicy: "lead-decide" }), /resolve the ambiguity yourself/);
  assert.match(
    formatMultiAgentPromptSection({ ...base, autoRework: false }),
    /Auto-rework is disabled: if the Worker fails/,
  );
  // Disabled or worker-less configs explain why delegate_task is unavailable and how to enable it.
  const disabled = formatMultiAgentPromptSection({ ...base, enabled: false });
  assert.match(disabled, /Multi-Agent Mode is OFF/);
  assert.match(disabled, /delegate_task is unavailable/);
  assert.match(disabled, /enable Multi-Agent Mode/);
  assert.match(disabled, /do not look for it with tool_search or codemode/i);
  const workerless = formatMultiAgentPromptSection({ ...base, worker: undefined });
  assert.match(workerless, /no Worker model is configured/);
  assert.match(workerless, /select a Worker model in Multi-Agent settings/);
});

test("parseWorkerHandoff extracts structured JSON or degrades safely", () => {
  const parsed = parseWorkerHandoff(
    'Done working.\n<handoff>{"status":"needs_input","summary":"Pick API style","evidence":"src/api.ts:42 — handler","changedFiles":["a.ts"],"verification":"not run","question":"REST or RPC?"}</handoff>',
  );
  assert.equal(parsed.status, "needs_input");
  assert.equal(parsed.summary, "Pick API style");
  assert.equal(parsed.evidence, "src/api.ts:42 — handler");
  assert.deepEqual(parsed.changedFiles, ["a.ts"]);
  assert.equal(parsed.question, "REST or RPC?");

  // Without an evidence field, the prose before <handoff> is preserved as evidence.
  const proseEvidence = parseWorkerHandoff(
    'Swept src/auth.ts:10 and src/session.ts:88.\n<handoff>{"status":"done","summary":"Auth lives in session.ts","changedFiles":[],"verification":"read-only"}</handoff>',
  );
  assert.equal(proseEvidence.evidence, "Swept src/auth.ts:10 and src/session.ts:88.");

  const longEvidence = parseWorkerHandoff(
    `<handoff>${JSON.stringify({ status: "done", summary: "s", evidence: "x".repeat(7000), changedFiles: [], verification: "" })}</handoff>`,
  );
  assert.ok(longEvidence.evidence.length <= 6024);
  assert.match(longEvidence.evidence, /evidence truncated/);

  const fallback = parseWorkerHandoff("Plain text reply without handoff tag.");
  assert.equal(fallback.status, "done");
  assert.match(fallback.summary, /Plain text reply/);
  assert.match(fallback.evidence, /Plain text reply/);

  // A Worker that ends with nothing to show must not look like a success.
  for (const empty of ["", "   \n\t ", "<handoff>not json</handoff>"]) {
    const silent = parseWorkerHandoff(empty);
    assert.equal(silent.status, "failed", `expected failed for ${JSON.stringify(empty)}`);
    assert.match(silent.summary, /without a final report/);
    assert.equal(silent.evidence, "");
  }
});

test("formatReportForLead includes Dir and Evidence, deduplicating summary-identical evidence", () => {
  const base = {
    workerId: "worker-01",
    agent: "explorer",
    title: "Survey",
    model: "p/m",
    status: "done",
    turn: 1,
    maxReworkRounds: 2,
    summary: "Auth lives in session.ts",
    evidence: "src/session.ts:88 — session store",
    cwd: "D:\\work\\other-pi",
    changedFiles: [],
    verification: "read-only sweep",
    tokens: 0,
    elapsedMs: 1,
    steps: [],
  };
  const text = formatReportForLead(base, "relay");
  assert.match(text, /Dir: D:\\work\\other-pi/);
  assert.match(text, /Evidence:\nsrc\/session\.ts:88/);
  const deduped = formatReportForLead({ ...base, evidence: base.summary, cwd: undefined }, "relay");
  assert.doesNotMatch(deduped, /Evidence:/);
  assert.doesNotMatch(deduped, /Dir:/);
});

test("parseWorkerHandoff returns untruncated fullReport from prose or raw parsed evidence", () => {
  // Prose before <handoff> wins as the full report, even when the JSON
  // evidence field is short (and even when the prose exceeds the inline cap).
  const longProse = `${"Detailed finding line src/x.ts:1\n".repeat(200)}TAIL-MARKER`;
  const proseParsed = parseWorkerHandoff(
    `${longProse}\n<handoff>${JSON.stringify({ status: "done", summary: "Long review", evidence: "src/x.ts:1", changedFiles: [], verification: "ok" })}</handoff>`,
  );
  assert.equal(proseParsed.fullReport, longProse);
  assert.equal(proseParsed.evidence, "src/x.ts:1");

  // Without prose, the raw parsed evidence is the full report, untruncated,
  // while the inline evidence stays capped.
  const rawEvidence = "x".repeat(7000);
  const evidenceParsed = parseWorkerHandoff(
    `<handoff>${JSON.stringify({ status: "done", summary: "s", evidence: rawEvidence, changedFiles: [], verification: "" })}</handoff>`,
  );
  assert.equal(evidenceParsed.fullReport, rawEvidence);
  assert.match(evidenceParsed.evidence, /evidence truncated/);

  // Short fully-inlined evidence is its own full report; plain prose and
  // empty replies degrade as before.
  const shortParsed = parseWorkerHandoff(
    '<handoff>{"status":"done","summary":"s","evidence":"src/a.ts:1","changedFiles":[],"verification":"ok"}</handoff>',
  );
  assert.equal(shortParsed.fullReport, "src/a.ts:1");
  assert.equal(parseWorkerHandoff("Plain reply.").fullReport, "Plain reply.");
  assert.equal(parseWorkerHandoff("").fullReport, "");
});

test("WorkerSessionRunner spills a >6000-char truncated prose report to a managed file", async (t) => {
  const userData = isolateDesktopDataRoot(t);
  const parentSessionId = "sess-report-truncated";
  const prose = `${"Detailed finding line with evidence src/x.ts:1\n".repeat(200)}TAIL-MARKER-XYZ`;
  assert.ok(prose.length > 6000);
  const lastText = `${prose}\n<handoff>${JSON.stringify({ status: "done", summary: "Long review done", changedFiles: [], verification: "ok" })}</handoff>`;
  const runner = makeFakeWorkerRunner(lastText);
  const report = await runFakeWorker(runner, parentSessionId);

  // Inline evidence stays bounded/truncated for the Lead...
  assert.match(report.evidence, /evidence truncated/);
  assert.doesNotMatch(report.evidence, /TAIL-MARKER-XYZ/);
  // ...while the full prose lands in the managed report file.
  const expectedPath = path.join(userData, "delegate-reports", parentSessionId, `${report.workerId}-turn-1.md`);
  assert.equal(report.reportPath, expectedPath);
  assert.equal(readFileSync(expectedPath, "utf8"), prose);
  const leadText = formatReportForLead(report, "relay");
  assert.ok(leadText.includes(`Full report: ${expectedPath} (use read with offset/limit to inspect the full text)`));
  assert.doesNotMatch(leadText, /TAIL-MARKER-XYZ/);
  // Reports survive parent disposal for later inspection.
  await runner.disposeParent(parentSessionId);
  assert.ok(existsSync(expectedPath));
});

test("WorkerSessionRunner preserves detailed prose alongside short JSON evidence in reportPath", async (t) => {
  const userData = isolateDesktopDataRoot(t);
  const parentSessionId = "sess-report-prose";
  const prose = [
    "1. src/a.ts:10 — handler returns 500 on empty input",
    "2. src/b.ts:20 — retry loop never surfaces the underlying error",
    "3. src/c.ts:30 — config flag is read once at module load",
  ].join("\n");
  const lastText = `${prose}\n<handoff>${JSON.stringify({ status: "done", summary: "Review complete", evidence: "src/a.ts:10 — see prose", changedFiles: [], verification: "read-only" })}</handoff>`;
  const runner = makeFakeWorkerRunner(lastText);
  const report = await runFakeWorker(runner, parentSessionId);

  assert.equal(report.evidence, "src/a.ts:10 — see prose");
  const expectedPath = path.join(userData, "delegate-reports", parentSessionId, `${report.workerId}-turn-1.md`);
  assert.equal(report.reportPath, expectedPath);
  assert.equal(readFileSync(expectedPath, "utf8"), prose);
  const leadText = formatReportForLead(report, "relay");
  assert.ok(leadText.includes(`Full report: ${expectedPath} (use read with offset/limit to inspect the full text)`));
});

test("WorkerSessionRunner does not create a report file for a short fully-inlined report", async (t) => {
  const userData = isolateDesktopDataRoot(t);
  const parentSessionId = "sess-report-short";
  const lastText =
    '<handoff>{"status":"done","summary":"All good","evidence":"src/a.ts:1 — entry","changedFiles":[],"verification":"ok"}</handoff>';
  const runner = makeFakeWorkerRunner(lastText);
  const report = await runFakeWorker(runner, parentSessionId);

  assert.equal(report.status, "done");
  assert.equal(report.reportPath, undefined);
  assert.doesNotMatch(formatReportForLead(report, "relay"), /Full report:/);
  assert.equal(existsSync(path.join(userData, "delegate-reports", parentSessionId)), false);
});

test("WorkerSessionRunner anchors a cross-directory Worker, forces untrusted, and rejects directory changes on continuation", async (t) => {
  const otherDir = mkdtempSync(path.join(tmpdir(), "pi-ma-other-"));
  t.after(() => rmSync(otherDir, { recursive: true, force: true }));
  const created = [];
  let activeResponse =
    '<handoff>{"status":"done","summary":"Surveyed other repo","evidence":"src/main.ts:7 — entry","changedFiles":[],"verification":"read-only"}</handoff>';
  const runner = new WorkerSessionRunner(async (params) => {
    created.push(params);
    return {
      async prompt() {},
      async abort() {},
      subscribe() {
        return () => {};
      },
      getLastAssistantText: () => activeResponse,
      async dispose() {},
    };
  });
  const manager = SessionManager.inMemory(process.cwd());
  const config = {
    enabled: true,
    worker: { provider: "opencode-go", modelId: "worker-1" },
    askPolicy: "relay",
    autoRework: true,
    maxReworkRounds: 3,
  };
  const baseInput = {
    parentSessionId: "sess-cwd",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config,
    parentActiveTools: ["read", "bash"],
    parentProjectTrusted: true,
    title: "Survey other repo",
    task: "Survey the other repository",
  };
  const turn1 = await runner.runTask({ ...baseInput, workerCwd: otherDir });
  assert.equal(created.length, 1);
  assert.equal(created[0].cwd, path.resolve(otherDir));
  assert.equal(created[0].parentProjectTrusted, false);
  assert.equal(turn1.cwd, path.resolve(otherDir));
  assert.equal(turn1.evidence, "src/main.ts:7 — entry");

  // Continuation without cwd keeps the Worker's directory and creates no new Worker.
  const turn2 = await runner.runTask({ ...baseInput, workerId: turn1.workerId, task: "One more question" });
  assert.equal(created.length, 1);
  assert.equal(turn2.cwd, path.resolve(otherDir));
  assert.equal(turn2.turn, 2);

  await assert.rejects(
    () => runner.runTask({ ...baseInput, workerId: turn1.workerId, workerCwd: process.cwd(), task: "Switch dir" }),
    /WORKER_DIR_CHANGED/,
  );
  await assert.rejects(() => runner.runTask({ ...baseInput, workerCwd: "relative/path" }), /WORKER_CWD_INVALID/);
  await assert.rejects(
    () => runner.runTask({ ...baseInput, workerCwd: path.join(otherDir, "does-not-exist") }),
    /WORKER_CWD_INVALID/,
  );
  assert.equal(created.length, 1);
});

test("delegate_task forwards cwd to the runner and renders Dir/Evidence in its result", async (t) => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-cwd-ext-"));
  const otherDir = mkdtempSync(path.join(tmpdir(), "pi-ma-cwd-other-"));
  t.after(() => {
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(otherDir, { recursive: true, force: true });
  });
  const manager = SessionManager.inMemory(agentDir);
  manager.appendCustomEntry(MULTI_AGENT_CUSTOM_TYPE, {
    enabled: true,
    worker: { provider: "p1", modelId: "w1" },
    askPolicy: "relay",
    autoRework: true,
    maxReworkRounds: 2,
  });
  let capturedInput;
  const fakeRunner = {
    async runTask(input) {
      capturedInput = input;
      return {
        workerId: "worker-01",
        agent: "explorer",
        title: input.title,
        model: "p1/w1",
        status: "done",
        turn: 1,
        maxReworkRounds: 2,
        summary: "Survey done",
        evidence: "src/main.ts:7 — entry",
        cwd: input.workerCwd,
        changedFiles: [],
        verification: "read-only",
        tokens: 0,
        elapsedMs: 1,
        steps: [],
      };
    },
    async disposeParent() {},
  };
  const ext = createMultiAgentExtension(new SessionPromptPolicy(false), { agentDir, runner: fakeRunner });
  const registeredTools = new Map();
  ext.factory({
    registerCommand() {},
    registerTool(tool) {
      registeredTools.set(tool.name, tool);
    },
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools: () => {},
    appendEntry: () => {},
    appendUsage: () => {},
    on: () => {},
  });
  const tool = registeredTools.get(DELEGATE_TASK_TOOL_NAME);
  assert.equal(tool.parameters.properties.cwd.type, "string");
  const result = await tool.execute(
    "call-1",
    { title: "Survey", task: "Survey", cwd: otherDir },
    undefined,
    undefined,
    { sessionManager: manager, cwd: process.cwd(), modelRegistry: {} },
  );
  assert.equal(capturedInput.workerCwd, otherDir);
  assert.match(result.content[0].text, /Evidence:\nsrc\/main\.ts:7/);
  assert.ok(result.content[0].text.includes(`Dir: ${otherDir}`));
});

test("WorkerSessionRunner streams steps, tracks usage, enforces rework cap, and exempts needs_input resumes", async () => {
  let activeResponse = "";
  const prompts = [];
  const listeners = new Set();
  let aborted = false;
  let disposed = false;

  const runner = new WorkerSessionRunner(async () => ({
    async prompt(text) {
      prompts.push(text);
      for (const l of listeners)
        l({
          type: "tool_execution_start",
          toolCallId: "tc-1",
          toolName: "bash",
          args: { description: "Run unit tests", command: "npm test" },
        });
      for (const l of listeners)
        l({
          type: "tool_execution_update",
          toolCallId: "tc-1",
          toolName: "bash",
          partialResult: { content: [{ type: "text", text: "running...\nEXIT:1" }] },
        });
      for (const l of listeners)
        l({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "bash", isError: false });
      for (const l of listeners) {
        l({
          type: "message_end",
          message: {
            role: "assistant",
            provider: "opencode-go",
            model: "worker-1",
            usage: USAGE_SAMPLE,
            content: [{ type: "text", text: 'Reviewing test failures now.\n<handoff>{"status":"done"}</handoff>' }],
          },
        });
      }
    },
    async abort() {
      aborted = true;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getLastAssistantText() {
      return activeResponse;
    },
    async dispose() {
      disposed = true;
    },
  }));

  const manager = SessionManager.inMemory(process.cwd());
  const updates = [];
  const usageRecords = [];
  const config = {
    enabled: true,
    worker: { provider: "opencode-go", modelId: "worker-1" },
    askPolicy: "relay",
    autoRework: true,
    maxReworkRounds: 1,
  };

  // Turn 1: Worker hits ambiguity -> needs_input
  activeResponse =
    '<handoff>{"status":"needs_input","summary":"Need UX choice","changedFiles":[],"verification":"pending","question":"Modal or inline?"}</handoff>';
  const turn1 = await runner.runTask({
    parentSessionId: "sess-1",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config,
    parentActiveTools: ["read", "bash", "delegate_task"],
    parentProjectTrusted: true,
    title: "Implement feature",
    task: "Build feature X",
    onUpdate: (snap) => updates.push(snap),
    onUsage: (provider, model, usage, note) => usageRecords.push({ provider, model, usage, note }),
  });
  assert.equal(turn1.workerId, "worker-01");
  assert.equal(turn1.status, "needs_input");
  assert.equal(turn1.turn, 1);
  assert.equal(turn1.steps.length, 1);
  assert.equal(turn1.steps[0].text, "Run unit tests");
  assert.deepEqual(turn1.steps[0].input, { description: "Run unit tests", command: "npm test" });
  assert.equal(turn1.steps[0].output, "EXIT:1");
  assert.equal(turn1.latestNote, "Reviewing test failures now.");
  assert.equal(usageRecords.length, 1);
  assert.equal(usageRecords[0].usage.totalTokens, 165);
  assert.ok(updates.length >= 2);

  // Turn 2: Resume after needs_input -> exempt from rework counter, still turn 2!
  activeResponse =
    '<handoff>{"status":"done","summary":"Implemented modal","changedFiles":["src/a.tsx"],"verification":"tests ok"}</handoff>';
  const turn2 = await runner.runTask({
    parentSessionId: "sess-1",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config,
    parentActiveTools: ["read", "bash"],
    parentProjectTrusted: true,
    title: "Implement feature",
    task: "Use modal.",
    workerId: "worker-01",
  });
  assert.equal(turn2.status, "done");
  assert.equal(turn2.turn, 2);

  // Turn 3: Rework round 1 of 1 allowed
  const turn3 = await runner.runTask({
    parentSessionId: "sess-1",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config,
    parentActiveTools: ["read", "bash"],
    parentProjectTrusted: true,
    title: "Fix lint",
    task: "Clean up lint error.",
    workerId: "worker-01",
  });
  assert.equal(turn3.turn, 3);

  // Turn 4: Exceeds maxReworkRounds=1 -> rejected with REWORK_LIMIT_REACHED
  await assert.rejects(
    () =>
      runner.runTask({
        parentSessionId: "sess-1",
        parentSessionManager: manager,
        cwd: process.cwd(),
        modelRegistry: makeFakeModelRegistry(),
        config,
        parentActiveTools: ["read", "bash"],
        parentProjectTrusted: true,
        title: "Extra rework",
        task: "Do another round.",
        workerId: "worker-01",
      }),
    /REWORK_LIMIT_REACHED/,
  );

  // An aborted delegation returns an interrupted report instead of throwing, so the
  // Lead still receives the worker id and the writes the host already observed.
  const controller = new globalThis.AbortController();
  controller.abort();
  const abortedReport = await runner.runTask({
    parentSessionId: "sess-1",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config,
    parentActiveTools: ["read"],
    parentProjectTrusted: true,
    title: "Aborted run",
    task: "Should abort",
    signal: controller.signal,
  });
  assert.equal(abortedReport.status, "interrupted");
  assert.equal(abortedReport.workerId, "worker-02");
  assert.match(abortedReport.summary, /interrupted before it reported/);
  assert.match(abortedReport.summary, /No write\/edit calls were observed/);
  assert.doesNotMatch(abortedReport.summary, /observed writes below/i);
  assert.equal(aborted, false); // aborted before prompt started

  await runner.disposeParent("sess-1");
  assert.equal(disposed, true);
  assert.equal(prompts.length, 3);
});

test("WorkerSessionRunner reports observed writes and keeps mutating steps when interrupted", async () => {
  const listeners = new Set();
  const controller = new globalThis.AbortController();
  let releasePrompt;
  const gate = new Promise((resolve) => {
    releasePrompt = resolve;
  });

  const runner = new WorkerSessionRunner(async () => ({
    async prompt() {
      const emit = (event) => {
        for (const listener of listeners) listener(event);
      };
      // 60 read steps exceed MAX_REPORT_STEPS; the writes after them must survive trimming.
      for (let index = 0; index < 60; index += 1) {
        emit({
          type: "tool_execution_start",
          toolCallId: `read-${index}`,
          toolName: "read",
          args: { path: `r${index}.ts` },
        });
        emit({ type: "tool_execution_end", toolCallId: `read-${index}`, toolName: "read", isError: false });
      }
      emit({ type: "tool_execution_start", toolCallId: "write-1", toolName: "write", args: { path: "src/a.ts" } });
      emit({ type: "tool_execution_end", toolCallId: "write-1", toolName: "write", isError: false });
      emit({ type: "tool_execution_start", toolCallId: "edit-1", toolName: "edit", args: { path: "src/b.ts" } });
      emit({ type: "tool_execution_start", toolCallId: "dup", toolName: "write", args: { path: "src/a.ts" } });
      await gate;
    },
    // A well-behaved Worker ends its run when the host aborts it.
    async abort() {
      releasePrompt();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getLastAssistantText: () => "",
    async dispose() {},
  }));

  const manager = SessionManager.inMemory(process.cwd());
  const running = runner.runTask({
    parentSessionId: "sess-interrupt",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config: {
      enabled: true,
      worker: { provider: "p1", modelId: "worker-1" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 2,
    },
    parentActiveTools: ["read", "write", "edit"],
    parentProjectTrusted: true,
    title: "Long run",
    task: "Edit files",
    toolCallId: "call-interrupt",
    signal: controller.signal,
  });

  // Wait until the Worker has emitted its steps, then interrupt mid-flight.
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  const report = await running;

  assert.equal(report.status, "interrupted");
  assert.deepEqual(report.observedFiles, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(report.changedFiles, ["src/a.ts", "src/b.ts"]);
  // Every write/edit survives, including the unfinished one; settled reads were trimmed first.
  assert.deepEqual(
    report.steps.filter((step) => step.tool === "write" || step.tool === "edit").map((step) => step.tool),
    ["write", "edit", "write"],
  );
  assert.equal(report.steps.length, 40);
  assert.equal(report.steps.at(-1)?.state, "run");
});

test("WorkerSessionRunner waits for an interrupted Worker to stop before reporting", async () => {
  const controller = new globalThis.AbortController();
  const events = [];
  let releasePrompt;
  const gate = new Promise((resolve) => {
    releasePrompt = resolve;
  });

  const runner = new WorkerSessionRunner(async () => ({
    async prompt() {
      events.push("prompt");
      await gate;
      events.push("worker-stopped");
    },
    async abort() {
      events.push("abort");
      // The Worker keeps writing for a while after the abort lands.
      setTimeout(() => releasePrompt(), 60);
    },
    subscribe() {
      return () => {};
    },
    getLastAssistantText: () => "",
    async dispose() {},
  }));

  const manager = SessionManager.inMemory(process.cwd());
  const running = runner.runTask({
    parentSessionId: "sess-stop-wait",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config: {
      enabled: true,
      worker: { provider: "p1", modelId: "worker-1" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 1,
    },
    parentActiveTools: ["bash"],
    parentProjectTrusted: true,
    title: "Slow stop",
    task: "Run something",
    signal: controller.signal,
  });

  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  const report = await running;

  // The report is only produced once the Worker actually stopped writing.
  assert.deepEqual(events, ["prompt", "abort", "worker-stopped"]);
  assert.equal(report.status, "interrupted");
  assert.doesNotMatch(report.summary, /did not stop in time/);
});

test("WorkerSessionRunner reports a Worker that never stops instead of waiting forever", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new globalThis.AbortController();

  const runner = new WorkerSessionRunner(async () => ({
    async prompt() {
      // Never settles, and abort() does not help: the run is wedged.
      await new Promise(() => {});
    },
    async abort() {},
    subscribe() {
      return () => {};
    },
    getLastAssistantText: () => "",
    async dispose() {},
  }));

  const manager = SessionManager.inMemory(process.cwd());
  const running = runner.runTask({
    parentSessionId: "sess-wedged",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config: {
      enabled: true,
      worker: { provider: "p1", modelId: "worker-1" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 1,
    },
    parentActiveTools: ["bash"],
    parentProjectTrusted: true,
    title: "Wedged",
    task: "Hang",
    signal: controller.signal,
  });

  // setImmediate stays unmocked, so awaiting it flushes microtasks until the run has
  // reached prompt() (and, after abort, until the stop-budget timer is registered);
  // only then is the mocked budget advanced instead of waiting the real 8s.
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(WORKER_STOP_BUDGET_MS);
  const report = await running;
  t.mock.timers.reset();

  assert.equal(report.status, "interrupted");
  assert.match(report.summary, /did not stop in time/);
  assert.match(report.summary, /may still be writing/);
});

test("WorkerSessionRunner keeps 200 mutating steps and trims reads instead of evicting writes", async () => {
  const listeners = new Set();
  const runner = new WorkerSessionRunner(async () => ({
    async prompt() {
      const emit = (event) => {
        for (const listener of listeners) listener(event);
      };
      for (let index = 0; index < 200; index += 1) {
        emit({
          type: "tool_execution_start",
          toolCallId: `w-${index}`,
          toolName: "write",
          args: { path: `w${index}.ts` },
        });
        emit({ type: "tool_execution_end", toolCallId: `w-${index}`, toolName: "write", isError: false });
      }
      // A read arriving at the ceiling must be dropped instead of evicting an old write.
      emit({ type: "tool_execution_start", toolCallId: "read-late", toolName: "read", args: { path: "r.ts" } });
      emit({ type: "tool_execution_end", toolCallId: "read-late", toolName: "read", isError: false });
      // The 201st write evicts only the oldest write, leaving exactly 200 retained writes.
      emit({ type: "tool_execution_start", toolCallId: "w-200", toolName: "write", args: { path: "w200.ts" } });
      emit({ type: "tool_execution_end", toolCallId: "w-200", toolName: "write", isError: false });
    },
    async abort() {},
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getLastAssistantText: () => '<handoff>{"status":"done","summary":"ok"}</handoff>',
    async dispose() {},
  }));

  const manager = SessionManager.inMemory(process.cwd());
  const report = await runner.runTask({
    parentSessionId: "sess-step-ceiling",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config: {
      enabled: true,
      worker: { provider: "p1", modelId: "worker-1" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 1,
    },
    parentActiveTools: ["bash"],
    parentProjectTrusted: true,
    title: "Many writes",
    task: "Write a lot",
  });

  assert.equal(report.status, "done");
  assert.equal(report.steps.length, 200);
  assert.ok(report.steps.every((step) => step.tool === "write"));
  assert.equal(report.steps[0].text, "write w1.ts");
  assert.equal(report.steps.at(-1).text, "write w200.ts");
});

test("WorkerSessionRunner blocks resuming a Worker that never stopped until its run settles", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new globalThis.AbortController();
  let releaseHung;
  const hung = new Promise((resolve) => {
    releaseHung = resolve;
  });
  let lastResponse = "";
  let promptCalls = 0;

  const runner = new WorkerSessionRunner(async () => ({
    async prompt() {
      promptCalls += 1;
      if (promptCalls === 1) await hung;
    },
    async abort() {},
    subscribe() {
      return () => {};
    },
    getLastAssistantText: () => lastResponse,
    async dispose() {},
  }));

  const manager = SessionManager.inMemory(process.cwd());
  const base = {
    parentSessionId: "sess-busy",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    parentActiveTools: ["bash"],
    parentProjectTrusted: true,
  };
  const config = {
    enabled: true,
    worker: { provider: "p1", modelId: "worker-1" },
    askPolicy: "relay",
    autoRework: true,
    maxReworkRounds: 1,
  };

  const running = runner.runTask({ ...base, config, title: "Wedged", task: "Hang", signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(WORKER_STOP_BUDGET_MS);
  const report = await running;
  t.mock.timers.reset();
  assert.equal(report.status, "interrupted");
  assert.match(report.summary, /did not stop in time/);

  // The old prompt is still running on the same Worker: a resume must be refused.
  await assert.rejects(
    () => runner.runTask({ ...base, config, workerId: report.workerId, title: "Wedged", task: "Resume" }),
    /WORKER_BUSY/,
  );

  // Once the hung prompt finally settles, resuming the Worker is allowed again.
  releaseHung();
  await new Promise((resolve) => setTimeout(resolve, 0));
  lastResponse = '<handoff>{"status":"done","summary":"Recovered"}</handoff>';
  const resumed = await runner.runTask({
    ...base,
    config,
    workerId: report.workerId,
    title: "Wedged",
    task: "Resume",
  });
  assert.equal(resumed.status, "done");
  assert.equal(resumed.summary, "Recovered");
});

test("WorkerSessionRunner resumes an interrupted Worker without spending a rework round", async () => {
  const controller = new globalThis.AbortController();
  const prompts = [];
  let lastResponse = "";
  let releasePrompt;

  const runner = new WorkerSessionRunner(async () => ({
    async prompt(text) {
      prompts.push(text);
      await new Promise((resolve) => {
        releasePrompt = resolve;
      });
    },
    async abort() {
      releasePrompt?.();
    },
    subscribe() {
      return () => {};
    },
    getLastAssistantText: () => lastResponse,
    async dispose() {},
  }));

  const manager = SessionManager.inMemory(process.cwd());
  const base = {
    parentSessionId: "sess-resume-interrupted",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    parentActiveTools: ["bash"],
    parentProjectTrusted: true,
  };
  const config = {
    enabled: true,
    worker: { provider: "p1", modelId: "worker-1" },
    askPolicy: "relay",
    autoRework: true,
    maxReworkRounds: 1,
  };

  const running = runner.runTask({ ...base, config, title: "Work", task: "Implement X", signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  const interrupted = await running;
  assert.equal(interrupted.status, "interrupted");

  // Resuming the same workerId continues the interrupted task: allowed even though
  // autoRework is off, and it must not consume the rework budget.
  lastResponse =
    '<handoff>{"status":"done","summary":"Finished","changedFiles":["a.ts"],"verification":"ok"}</handoff>';
  const resumed = runner.runTask({
    ...base,
    config: { ...config, autoRework: false },
    workerId: interrupted.workerId,
    title: "Work",
    task: "Continue the interrupted task",
  });
  while (prompts.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  releasePrompt?.();
  const second = await resumed;

  assert.equal(second.status, "done");
  assert.equal(second.turn, 2);
  assert.match(prompts[1], /Resuming an interrupted run/);

  // Once it has reported done, a follow-up is a real rework and is gated as before.
  await assert.rejects(
    () =>
      runner.runTask({
        ...base,
        config: { ...config, autoRework: false },
        workerId: interrupted.workerId,
        title: "Work",
        task: "Polish",
      }),
    /REWORK_DISABLED/,
  );
});

test("formatReportForLead flags an interrupted Worker and writes it did not declare", () => {
  const text = formatReportForLead(
    {
      workerId: "worker-03",
      agent: "worker",
      title: "Implement",
      model: "p/m",
      status: "interrupted",
      turn: 1,
      maxReworkRounds: 2,
      summary: "Worker execution was interrupted before it reported.",
      changedFiles: [],
      observedFiles: ["src/stray.ts"],
      verification: "",
      tokens: 0,
      elapsedMs: 5,
      steps: [],
    },
    "relay",
  );
  assert.match(text, /status=interrupted/);
  assert.match(text, /Observed writes not in the report: src\/stray\.ts/);
  assert.match(text, /Inspect the observed writes above/);
  assert.match(text, /unverified and may be partial/);
  assert.match(text, /Do not report this task as done/);

  const noneObserved = formatReportForLead(
    {
      workerId: "worker-04",
      agent: "worker",
      title: "Implement",
      model: "p/m",
      status: "interrupted",
      turn: 1,
      maxReworkRounds: 2,
      summary: "Worker execution was interrupted before it reported.",
      changedFiles: [],
      verification: "",
      tokens: 0,
      elapsedMs: 5,
      steps: [],
    },
    "relay",
  );
  assert.match(noneObserved, /No write\/edit calls were observed/);
  assert.doesNotMatch(noneObserved, /observed writes above/i);
});

test("WorkerSessionRunner exposes the live delegation snapshot keyed by parent toolCallId until completion", async () => {
  const listeners = new Set();
  let liveDuringRun;
  const runner = new WorkerSessionRunner(async () => ({
    async prompt() {
      for (const l of listeners)
        l({ type: "tool_execution_start", toolCallId: "tc-9", toolName: "bash", args: { command: "npm test" } });
      // No further Worker activity: the stored snapshot's elapsedMs stays
      // frozen, so getLiveReports must recompute it at read time.
      await new Promise((resolve) => setTimeout(resolve, 30));
      liveDuringRun = runner.getLiveReports("sess-live");
    },
    async abort() {},
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getLastAssistantText() {
      return '<handoff>{"status":"done","summary":"ok","changedFiles":[],"verification":"done"}</handoff>';
    },
    async dispose() {},
  }));
  const manager = SessionManager.inMemory(process.cwd());
  const report = await runner.runTask({
    parentSessionId: "sess-live",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config: {
      enabled: true,
      worker: { provider: "opencode-go", modelId: "worker-1" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 1,
    },
    parentActiveTools: ["bash"],
    parentProjectTrusted: true,
    title: "Live snapshot",
    task: "Run tests",
    toolCallId: "call-delegate-1",
  });
  assert.equal(report.status, "done");
  assert.equal(liveDuringRun.length, 1);
  assert.equal(liveDuringRun[0].toolCallId, "call-delegate-1");
  assert.equal(liveDuringRun[0].report.status, "running");
  assert.equal(liveDuringRun[0].report.steps.length, 1);
  assert.equal(liveDuringRun[0].report.steps[0].tool, "bash");
  assert.ok(
    liveDuringRun[0].report.elapsedMs >= 25,
    `expected recomputed elapsedMs>=25, got ${liveDuringRun[0].report.elapsedMs}`,
  );
  assert.deepEqual(runner.getLiveReports("sess-live"), []);
  assert.deepEqual(runner.getLiveReports("unknown-session"), []);
});

test("WorkerSessionRunner resolves profile model/tools and rejects agent mismatch on continuation", async () => {
  const created = [];
  const runner = new WorkerSessionRunner(async (params) => {
    created.push(params);
    return {
      async prompt() {},
      async abort() {},
      subscribe() {
        return () => {};
      },
      getLastAssistantText() {
        return '<handoff>{"status":"done","summary":"ok","changedFiles":[],"verification":"ok"}</handoff>';
      },
      async dispose() {},
    };
  });
  const manager = SessionManager.inMemory(process.cwd());
  const base = {
    parentSessionId: "sess-profile",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config: {
      enabled: true,
      worker: { provider: "p1", modelId: "worker-a" },
      profileModels: { explorer: { provider: "p2", modelId: "cheap-1" } },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 1,
    },
    parentActiveTools: ["read", "bash", "edit", "write", "grep", "delegate_task"],
    parentProjectTrusted: true,
  };
  const report = await runner.runTask({ ...base, title: "Survey", task: "Find X", agent: "explorer" });
  assert.equal(report.agent, "explorer");
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].workerRef, { provider: "p2", modelId: "cheap-1" });
  assert.deepEqual(created[0].allowedTools, ["read", "bash", "grep"]);
  assert.match(created[0].systemPromptExtra, /Explorer/);
  // Continuation with a different profile is rejected with guidance.
  await assert.rejects(
    () => runner.runTask({ ...base, title: "Review", task: "Review it", workerId: report.workerId, agent: "reviewer" }),
    /AGENT_MISMATCH/,
  );
  // Continuation without agent keeps the original profile and reuses the worker.
  const again = await runner.runTask({ ...base, title: "Survey more", task: "Find Y", workerId: report.workerId });
  assert.equal(again.agent, "explorer");
  assert.equal(created.length, 1);
  // Unknown profiles fail before creating a worker.
  await assert.rejects(
    () => runner.runTask({ ...base, title: "Nope", task: "Nope", agent: "wizard" }),
    /UNKNOWN_AGENT_PROFILE/,
  );
  assert.equal(created.length, 1);
});

test("WorkerSessionRunner runs distinct new workers concurrently while serializing same workerId", async () => {
  const events = [];
  let count = 0;
  let releaseBoth;
  const barrier = new Promise((resolve) => {
    releaseBoth = resolve;
  });

  const runner = new WorkerSessionRunner(async () => {
    const id = ++count;
    return {
      async prompt() {
        events.push(`start-${id}`);
        if (events.filter((e) => e.startsWith("start-")).length === 2) {
          releaseBoth();
        }
        await barrier;
        events.push(`end-${id}`);
      },
      async abort() {},
      subscribe() {
        return () => {};
      },
      getLastAssistantText() {
        return `<handoff>{"status":"done","summary":"done-${id}","changedFiles":[],"verification":"ok"}</handoff>`;
      },
      async dispose() {},
    };
  });

  const manager = SessionManager.inMemory(process.cwd());
  const config = {
    enabled: true,
    worker: { provider: "opencode-go", modelId: "worker-1" },
    askPolicy: "relay",
    autoRework: true,
    maxReworkRounds: 2,
  };
  const base = {
    parentSessionId: "sess-parallel",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config,
    parentActiveTools: ["read", "bash"],
    parentProjectTrusted: true,
  };

  const [r1, r2] = await Promise.all([
    runner.runTask({ ...base, title: "Parallel A", task: "Task A" }),
    runner.runTask({ ...base, title: "Parallel B", task: "Task B" }),
  ]);

  assert.equal(r1.status, "done");
  assert.equal(r2.status, "done");
  assert.deepEqual(events.slice(0, 2), ["start-1", "start-2"]);
  await runner.disposeParent("sess-parallel");
});

test("WorkerSessionRunner persisted seq never reuses worker ids across disposeParent and a fresh runner", async (t) => {
  const userData = isolateDesktopDataRoot(t);
  const parentSessionId = "sess-persist-seq";
  const fake = makeSessionFileWorkerFactory();
  const runner1 = new WorkerSessionRunner(fake.factory);
  const first = await runner1.runTask(persistedTaskInput(parentSessionId));
  assert.equal(first.workerId, "worker-01");
  const expectedDir = path.join(userData, "worker-sessions", parentSessionId);
  assert.equal(fake.created[0].sessionDir, expectedDir);
  await runner1.disposeParent(parentSessionId);
  // disposeParent clears memory only: the persisted index survives on disk.
  assert.ok(existsSync(path.join(expectedDir, "index.json")));
  const second = await runner1.runTask(persistedTaskInput(parentSessionId, { task: "Another task" }));
  assert.equal(second.workerId, "worker-02");
  await runner1.disposeParent(parentSessionId);
  const runner2 = new WorkerSessionRunner(fake.factory);
  const third = await runner2.runTask(persistedTaskInput(parentSessionId, { task: "Third task" }));
  assert.equal(third.workerId, "worker-03");
  const index = JSON.parse(readFileSync(path.join(expectedDir, "index.json"), "utf8"));
  assert.equal(index.version, 1);
  assert.equal(index.seq, 3);
  assert.deepEqual(Object.keys(index.workers).sort(), ["worker-01", "worker-02", "worker-03"]);
});

test("WorkerSessionRunner lazily restores a persisted worker with its metadata and validations", async (t) => {
  const userData = isolateDesktopDataRoot(t);
  const otherDir = mkdtempSync(path.join(tmpdir(), "pi-ma-persist-other-"));
  t.after(() => rmSync(otherDir, { recursive: true, force: true }));
  const parentSessionId = "sess-persist-restore";
  const fake = makeSessionFileWorkerFactory();
  fake.setUsage(usageWithTokens(100));
  fake.setResponse(
    '<handoff>{"status":"needs_input","summary":"Need choice","changedFiles":[],"verification":"pending","question":"A or B?"}</handoff>',
  );
  const runner1 = new WorkerSessionRunner(fake.factory);
  const turn1 = await runner1.runTask(persistedTaskInput(parentSessionId, { agent: "explorer" }));
  assert.equal(turn1.workerId, "worker-01");
  assert.equal(turn1.agent, "explorer");
  assert.equal(turn1.model, "p2/cheap-1");
  assert.equal(turn1.status, "needs_input");
  assert.equal(turn1.tokens, 100);
  const sessionDir = fake.created[0].sessionDir;
  assert.equal(sessionDir, path.join(userData, "worker-sessions", parentSessionId));
  const sessionFile = path.join(sessionDir, "fake-worker-1.jsonl");
  assert.ok(existsSync(sessionFile));
  const readIndex = () => JSON.parse(readFileSync(path.join(sessionDir, "index.json"), "utf8"));
  assert.deepEqual(readIndex().workers["worker-01"], {
    workerId: "worker-01",
    cwd: path.resolve(process.cwd()),
    agent: "explorer",
    modelKey: "p2/cheap-1",
    reworkCount: 0,
    turnCount: 1,
    lastStatus: "needs_input",
    totalTokens: 100,
    sessionFile,
  });
  await runner1.disposeParent(parentSessionId);
  assert.ok(existsSync(sessionFile));
  assert.ok(existsSync(path.join(sessionDir, "index.json")));

  // Fresh runner: continuing worker-01 lazily reopens the persisted session file.
  fake.setUsage(usageWithTokens(50));
  fake.setResponse('<handoff>{"status":"done","summary":"chose A","changedFiles":[],"verification":"ok"}</handoff>');
  const runner2 = new WorkerSessionRunner(fake.factory);
  const turn2 = await runner2.runTask(persistedTaskInput(parentSessionId, { workerId: "worker-01", task: "Use A" }));
  assert.equal(fake.created.length, 2);
  assert.equal(fake.created[1].sessionFile, sessionFile);
  assert.equal(fake.created[1].sessionDir, sessionDir);
  assert.equal(fake.created[1].cwd, path.resolve(process.cwd()));
  assert.deepEqual(fake.created[1].workerRef, { provider: "p2", modelId: "cheap-1" });
  assert.equal(turn2.turn, 2);
  assert.equal(turn2.agent, "explorer");
  assert.equal(turn2.tokens, 150);

  // Live continuation spends one rework round (turn 3).
  fake.setUsage(usageWithTokens(25));
  const turn3 = await runner2.runTask(persistedTaskInput(parentSessionId, { workerId: "worker-01", task: "Polish" }));
  assert.equal(turn3.turn, 3);
  assert.equal(turn3.tokens, 175);
  assert.equal(readIndex().workers["worker-01"].reworkCount, 1);
  assert.equal(readIndex().workers["worker-01"].turnCount, 3);
  await runner2.disposeParent(parentSessionId);

  // On a fresh runner every validation fires from persisted metadata BEFORE any handle is created.
  const runner3 = new WorkerSessionRunner(fake.factory);
  const createdBefore = fake.created.length;
  await assert.rejects(
    () => runner3.runTask(persistedTaskInput(parentSessionId, { workerId: "worker-01", agent: "reviewer" })),
    /AGENT_MISMATCH/,
  );
  await assert.rejects(
    () => runner3.runTask(persistedTaskInput(parentSessionId, { workerId: "worker-01", workerCwd: otherDir })),
    /WORKER_DIR_CHANGED/,
  );
  await assert.rejects(
    () =>
      runner3.runTask(
        persistedTaskInput(parentSessionId, {
          workerId: "worker-01",
          config: {
            enabled: true,
            worker: { provider: "p1", modelId: "worker-a" },
            profileModels: { explorer: { provider: "p3", modelId: "other" } },
            askPolicy: "relay",
            autoRework: true,
            maxReworkRounds: 3,
          },
        }),
      ),
    /WORKER_MODEL_CHANGED/,
  );
  await assert.rejects(
    () =>
      runner3.runTask(
        persistedTaskInput(parentSessionId, {
          workerId: "worker-01",
          config: {
            enabled: true,
            worker: { provider: "p1", modelId: "worker-a" },
            profileModels: { explorer: { provider: "p2", modelId: "cheap-1" } },
            askPolicy: "relay",
            autoRework: true,
            maxReworkRounds: 1,
          },
        }),
      ),
    /REWORK_LIMIT_REACHED/,
  );
  await assert.rejects(
    () =>
      runner3.runTask(
        persistedTaskInput(parentSessionId, {
          workerId: "worker-01",
          config: {
            enabled: true,
            worker: { provider: "p1", modelId: "worker-a" },
            profileModels: { explorer: { provider: "p2", modelId: "cheap-1" } },
            askPolicy: "relay",
            autoRework: false,
            maxReworkRounds: 3,
          },
        }),
      ),
    /REWORK_DISABLED/,
  );
  assert.equal(fake.created.length, createdBefore);

  // A valid continuation then restores and spends rework round 2 (turn 4, tokens keep accumulating).
  fake.setUsage(usageWithTokens(25));
  const turn4 = await runner3.runTask(
    persistedTaskInput(parentSessionId, { workerId: "worker-01", task: "Final polish" }),
  );
  assert.equal(fake.created.length, createdBefore + 1);
  assert.equal(fake.created.at(-1).sessionFile, sessionFile);
  assert.equal(turn4.turn, 4);
  assert.equal(turn4.tokens, 200);
  assert.equal(readIndex().workers["worker-01"].reworkCount, 2);
  assert.equal(readIndex().workers["worker-01"].lastStatus, "done");
});

test("WorkerSessionRunner does not mutate persisted counters when lazy-restore creation fails", async (t) => {
  isolateDesktopDataRoot(t);
  const parentSessionId = "sess-persist-restore-fail";
  const fake = makeSessionFileWorkerFactory();
  const runner1 = new WorkerSessionRunner(fake.factory);
  const turn1 = await runner1.runTask(persistedTaskInput(parentSessionId));
  assert.equal(turn1.turn, 1);
  const sessionDir = fake.created[0].sessionDir;
  const readRecord = () => JSON.parse(readFileSync(path.join(sessionDir, "index.json"), "utf8")).workers["worker-01"];
  assert.equal(readRecord().turnCount, 1);
  assert.equal(readRecord().reworkCount, 0);
  await runner1.disposeParent(parentSessionId);
  let attempts = 0;
  const runner2 = new WorkerSessionRunner(async () => {
    attempts += 1;
    throw new Error("restore boom");
  });
  await assert.rejects(
    () => runner2.runTask(persistedTaskInput(parentSessionId, { workerId: "worker-01" })),
    /restore boom/,
  );
  assert.equal(attempts, 1);
  assert.equal(readRecord().turnCount, 1);
  assert.equal(readRecord().reworkCount, 0);
  const runner3 = new WorkerSessionRunner(fake.factory);
  const turn2 = await runner3.runTask(persistedTaskInput(parentSessionId, { workerId: "worker-01" }));
  assert.equal(turn2.turn, 2);
  assert.equal(readRecord().reworkCount, 1);
});

test("WorkerSessionRunner reports UNKNOWN_WORKER for a missing persisted sessionFile without creating a handle", async (t) => {
  isolateDesktopDataRoot(t);
  const parentSessionId = "sess-persist-missing-file";
  const fake = makeSessionFileWorkerFactory();
  const runner1 = new WorkerSessionRunner(fake.factory);
  await runner1.runTask(persistedTaskInput(parentSessionId));
  const sessionDir = fake.created[0].sessionDir;
  const sessionFile = JSON.parse(readFileSync(path.join(sessionDir, "index.json"), "utf8")).workers["worker-01"]
    .sessionFile;
  assert.ok(sessionFile && existsSync(sessionFile));
  await runner1.disposeParent(parentSessionId);
  rmSync(sessionFile, { force: true });
  const runner2 = new WorkerSessionRunner(fake.factory);
  await assert.rejects(
    () => runner2.runTask(persistedTaskInput(parentSessionId, { workerId: "worker-01" })),
    (error) => /UNKNOWN_WORKER/.test(error.message) && /Omit workerId/.test(error.message),
  );
  await assert.rejects(
    () => runner2.runTask(persistedTaskInput(parentSessionId, { workerId: "worker-99" })),
    /UNKNOWN_WORKER/,
  );
  assert.equal(fake.created.length, 1);
});

test("WorkerSessionRunner.removeParentData disposes live handles and deletes persisted worker data", async (t) => {
  isolateDesktopDataRoot(t);
  const parentSessionId = "sess-persist-remove";
  const fake = makeSessionFileWorkerFactory();
  const runner = new WorkerSessionRunner(fake.factory);
  await runner.runTask(persistedTaskInput(parentSessionId));
  const dir = fake.created[0].sessionDir;
  assert.ok(existsSync(path.join(dir, "index.json")));
  await runner.removeParentData(parentSessionId);
  assert.deepEqual(fake.disposed, [1]);
  assert.equal(existsSync(dir), false);
  await assert.rejects(
    () => runner.runTask(persistedTaskInput(parentSessionId, { workerId: "worker-01" })),
    /UNKNOWN_WORKER/,
  );
  assert.equal(fake.created.length, 1);
  await runner.removeParentData("sess-persist-never-existed");
});

test("createSdkWorkerHandle persists via SessionManager.create and reopens via SessionManager.open", async (t) => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-sdk-persist-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-fixture-key" } }),
  );
  const parentServices = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    resourceLoaderOptions: { noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true },
  });
  const snapshot = {
    version: 1,
    revision: 1,
    discoveredAt: new Date().toISOString(),
    components: {},
    defaults: {},
  };
  const runtime = new ToolchainRuntime({
    fetchSnapshot: async () => snapshot,
    resolveProject: async (cwd, intent) => ({
      id: "offline-test",
      inventoryRevision: 1,
      workspaceKey: "ws",
      requirementsHash: "req",
      cwd,
      intent,
      commands: {},
      summary: [],
    }),
  });
  runtime.apply(snapshot);
  const sessionDir = path.join(agentDir, "worker-sessions");
  const handles = [];
  t.after(async () => {
    for (const handle of handles) await handle.dispose().catch(() => undefined);
  });
  const streamFor = (text) => (requestModel) => {
    const message = {
      role: "assistant",
      content: [{ type: "text", text }],
      api: requestModel.api,
      provider: requestModel.provider,
      model: requestModel.id,
      stopReason: "stop",
      timestamp: Date.now(),
      usage: USAGE_SAMPLE,
    };
    const stream = ai.createAssistantMessageEventStream();
    void Promise.resolve().then(() => {
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
    });
    return stream;
  };
  const baseParams = {
    cwd: agentDir,
    agentDir,
    modelRegistry: { find: (provider, modelId) => parentServices.modelRuntime.getModel(provider, modelId) },
    workerRef: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
    allowedTools: ["read"],
    parentSource: "local",
    parentProjectTrusted: true,
    toolchainRuntime: runtime,
    sessionDir,
  };
  const handle1 = await createSdkWorkerHandle({
    ...baseParams,
    onSessionCreated: (inner) => {
      inner.agent.streamFunction = streamFor(
        '<handoff>{"status":"done","summary":"first turn","changedFiles":[],"verification":"ok"}</handoff>',
      );
    },
  });
  handles.push(handle1);
  await handle1.prompt("Persist this worker conversation");
  const sessionFile = handle1.getSessionFile();
  assert.ok(sessionFile, "persisted worker should report a sessionFile");
  assert.equal(path.dirname(path.resolve(sessionFile)), path.resolve(sessionDir));
  assert.ok(existsSync(sessionFile));
  await handle1.dispose();
  // Disposing removes only the ephemeral execution history, never the conversation JSONL.
  assert.ok(existsSync(sessionFile));
  let created2;
  const handle2 = await createSdkWorkerHandle({
    ...baseParams,
    sessionFile,
    onSessionCreated: (inner) => {
      created2 = inner;
      inner.agent.streamFunction = streamFor(
        '<handoff>{"status":"done","summary":"second turn","changedFiles":[],"verification":"ok"}</handoff>',
      );
    },
  });
  handles.push(handle2);
  assert.equal(path.resolve(handle2.getSessionFile()), path.resolve(sessionFile));
  const restoredUserText = created2.sessionManager
    .getBranch()
    .filter((entry) => entry.type === "message" && entry.message.role === "user")
    .flatMap((entry) => (Array.isArray(entry.message.content) ? entry.message.content : []))
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  assert.match(restoredUserText, /Persist this worker conversation/);
  await handle2.prompt("Continue the persisted worker");
  assert.equal(parseWorkerHandoff(handle2.getLastAssistantText()).summary, "second turn");
  await handle2.dispose();
});

test("SessionToolPolicy and createMultiAgentExtension gate delegate_task cleanly", async (t) => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-ext-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const manager = SessionManager.inMemory(agentDir);
  setAgentSessionSource(manager, "local");
  const policy = new SessionToolPolicy(manager, ["read", "bash"]);
  policy.bind({
    getActiveToolNames: () => ["read", "bash", DELEGATE_TASK_TOOL_NAME],
    setActiveToolsByName: () => {},
    getAllTools: () => [{ name: "read" }, { name: "bash" }, { name: DELEGATE_TASK_TOOL_NAME }],
  });
  let multiAgentEnabledFlag = false;
  policy.setMultiAgentEnabled(() => multiAgentEnabledFlag);
  assert.equal(policy.isAllowed(DELEGATE_TASK_TOOL_NAME), false);
  multiAgentEnabledFlag = true;
  assert.equal(policy.isAllowed(DELEGATE_TASK_TOOL_NAME), true);

  const prompt = new SessionPromptPolicy(false);
  const ext = createMultiAgentExtension(prompt, { agentDir });
  let activeTools = ["read", "bash"];
  const registeredTools = new Map();
  const registeredCommands = new Map();
  const eventHandlers = new Map();
  const notifications = [];

  const mockPi = {
    registerCommand(name, spec) {
      registeredCommands.set(name, spec);
    },
    registerTool(tool) {
      registeredTools.set(tool.name, tool);
    },
    getActiveTools: () => activeTools,
    getAllTools: () => Array.from(registeredTools.values()).map((tool) => ({ name: tool.name })),
    setActiveTools: (next) => {
      activeTools = [...next];
    },
    appendEntry: (customType, data) => manager.appendCustomEntry(customType, data),
    appendUsage: () => {},
    on: (ev, fn) => eventHandlers.set(ev, fn),
  };

  ext.factory(mockPi);
  assert.ok(registeredTools.has(DELEGATE_TASK_TOOL_NAME));
  assert.ok(registeredCommands.has("delegate"));

  const ctx = {
    sessionManager: manager,
    hasUI: true,
    ui: { notify: (msg, type) => notifications.push({ msg, type }) },
  };
  await eventHandlers.get("session_start")({}, ctx);
  assert.equal(activeTools.includes(DELEGATE_TASK_TOOL_NAME), false);

  // Trying `/delegate on` without a Worker warns instead of enabling broken state
  await registeredCommands.get("delegate").handler("on", ctx);
  assert.equal(activeTools.includes(DELEGATE_TASK_TOOL_NAME), false);
  assert.equal(notifications[0].type, "warning");

  // Save a global default with Worker and toggle on/off
  const snap = readMultiAgentSettings(agentDir);
  await saveMultiAgentSettings(
    {
      enabled: false,
      worker: { provider: "p1", modelId: "w1" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 2,
    },
    snap.version,
    agentDir,
  );
  await registeredCommands.get("delegate").handler("on", ctx);
  assert.equal(activeTools.includes(DELEGATE_TASK_TOOL_NAME), true);

  await registeredCommands.get("delegate").handler("off", ctx);
  assert.equal(activeTools.includes(DELEGATE_TASK_TOOL_NAME), false);
});

test("createSdkWorkerHandle initializes a real ModelRuntime and prompts without checkAuth error", async (t) => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-sdk-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-fixture-key" } }),
  );
  const parentServices = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    resourceLoaderOptions: { noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true },
  });

  const snapshot = {
    version: 1,
    revision: 1,
    discoveredAt: new Date().toISOString(),
    components: {},
    defaults: {},
  };
  const runtime = new ToolchainRuntime({
    fetchSnapshot: async () => snapshot,
    resolveProject: async (cwd, intent) => ({
      id: "offline-test",
      inventoryRevision: 1,
      workspaceKey: "ws",
      requirementsHash: "req",
      cwd,
      intent,
      commands: {},
      summary: [],
    }),
  });
  runtime.apply(snapshot);

  const handle = await createSdkWorkerHandle({
    cwd: agentDir,
    agentDir,
    modelRegistry: { find: (provider, modelId) => parentServices.modelRuntime.getModel(provider, modelId) },
    workerRef: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
    allowedTools: ["read", "bash"],
    parentSource: "local",
    parentProjectTrusted: true,
    toolchainRuntime: runtime,
    onSessionCreated: (inner) => {
      inner.agent.streamFunction = (requestModel) => {
        const message = {
          role: "assistant",
          content: [
            {
              type: "text",
              text: '<handoff>{"status":"done","summary":"SDK checkAuth ok","changedFiles":[],"verification":"ok"}</handoff>',
            },
          ],
          api: requestModel.api,
          provider: requestModel.provider,
          model: requestModel.id,
          stopReason: "stop",
          timestamp: Date.now(),
          usage: USAGE_SAMPLE,
        };
        const stream = ai.createAssistantMessageEventStream();
        void Promise.resolve().then(() => {
          stream.push({ type: "done", reason: "stop", message });
          stream.end();
        });
        return stream;
      };
    },
  });

  t.after(async () => {
    await handle.dispose();
  });

  await handle.prompt("Verify worker runtime prompt");
  const parsed = parseWorkerHandoff(handle.getLastAssistantText());
  assert.equal(parsed.status, "done");
  assert.equal(parsed.summary, "SDK checkAuth ok");
});

test("createSdkWorkerHandle omits a Worker's empty aborted turn from its own context", async (t) => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-sdk-abort-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-fixture-key" } }),
  );
  const parentServices = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    resourceLoaderOptions: { noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true },
  });

  const snapshot = {
    version: 1,
    revision: 1,
    discoveredAt: new Date().toISOString(),
    components: {},
    defaults: {},
  };
  const runtime = new ToolchainRuntime({
    fetchSnapshot: async () => snapshot,
    resolveProject: async (cwd, intent) => ({
      id: "offline-test",
      inventoryRevision: 1,
      workspaceKey: "ws",
      requirementsHash: "req",
      cwd,
      intent,
      commands: {},
      summary: [],
    }),
  });
  runtime.apply(snapshot);

  let created;
  const handle = await createSdkWorkerHandle({
    cwd: agentDir,
    agentDir,
    modelRegistry: { find: (provider, modelId) => parentServices.modelRuntime.getModel(provider, modelId) },
    workerRef: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
    allowedTools: ["read", "bash"],
    parentSource: "local",
    parentProjectTrusted: true,
    toolchainRuntime: runtime,
    onSessionCreated: (inner) => {
      created = inner;
      inner.agent.streamFunction = (requestModel) => {
        const message = {
          role: "assistant",
          content: [],
          api: requestModel.api,
          provider: requestModel.provider,
          model: requestModel.id,
          stopReason: "error",
          errorMessage: "This operation was aborted",
          timestamp: Date.now(),
          usage: USAGE_SAMPLE,
        };
        const stream = ai.createAssistantMessageEventStream();
        void Promise.resolve().then(() => {
          stream.push({ type: "error", reason: "error", error: message });
          stream.end();
        });
        return stream;
      };
    },
  });
  t.after(async () => {
    await handle.dispose();
  });

  await handle.prompt("Run and get interrupted");
  // The omission runs after the SDK persists the aborted turn.
  await new Promise((resolve) => setImmediate(resolve));

  const branch = created.sessionManager.getBranch();
  const aborted = branch.find(
    (entry) =>
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      Array.isArray(entry.message.content) &&
      entry.message.content.length === 0,
  );
  assert.ok(aborted, "fixture did not produce the empty aborted turn");
  assert.equal(
    branch.some((entry) => entry.type === "context_edit" && entry.targetId === aborted.id),
    true,
    "the Worker's empty aborted turn was not omitted",
  );
});

test("Worker stop timing is derived from the parent cancellation grace", () => {
  assert.equal(WORKER_STOP_BUDGET_MS, 8_000);
  assert.ok(WORKER_STOP_BUDGET_MS < DEFAULT_SESSION_STOP_TIMING.toolGraceMs);
  assert.equal(WORKER_STOP_TIMING.toolGraceMs, 5_000);
  assert.ok(WORKER_STOP_TIMING.toolGraceMs < WORKER_STOP_BUDGET_MS);
  assert.equal(WORKER_STOP_TIMING.nestedToolGraceMs, 3_000);
  assert.ok(WORKER_STOP_TIMING.nestedToolGraceMs < WORKER_STOP_TIMING.toolGraceMs);
  assert.equal(WORKER_STOP_TIMING.modelGraceMs, 1_000);
});

test("a Worker's tool_history_get reads the tool executions recorded this turn", async (t) => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-sdk-history-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-fixture-key" } }),
  );
  writeFileSync(path.join(agentDir, "note.txt"), "fixture content");
  const parentServices = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    resourceLoaderOptions: { noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true },
  });

  const snapshot = {
    version: 1,
    revision: 1,
    discoveredAt: new Date().toISOString(),
    components: {},
    defaults: {},
  };
  const runtime = new ToolchainRuntime({
    fetchSnapshot: async () => snapshot,
    resolveProject: async (cwd, intent) => ({
      id: "offline-test",
      inventoryRevision: 1,
      workspaceKey: "ws",
      requirementsHash: "req",
      cwd,
      intent,
      commands: {},
      summary: [],
    }),
  });
  runtime.apply(snapshot);

  let created;
  let requestCount = 0;
  const handle = await createSdkWorkerHandle({
    cwd: agentDir,
    agentDir,
    modelRegistry: { find: (provider, modelId) => parentServices.modelRuntime.getModel(provider, modelId) },
    workerRef: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
    allowedTools: ["read", "tool_history_get"],
    parentSource: "local",
    parentProjectTrusted: true,
    toolchainRuntime: runtime,
    onSessionCreated: (inner) => {
      created = inner;
      inner.agent.streamFunction = (requestModel) => {
        requestCount += 1;
        const step = requestCount;
        const content =
          step === 1
            ? [{ type: "toolCall", id: "call-read-1", name: "read", arguments: { path: "note.txt" } }]
            : step === 2
              ? [{ type: "toolCall", id: "call-history-1", name: "tool_history_get", arguments: { limit: 10 } }]
              : [
                  {
                    type: "text",
                    text: '<handoff>{"status":"done","summary":"checked","changedFiles":[],"verification":"read note.txt"}</handoff>',
                  },
                ];
        const message = {
          role: "assistant",
          content,
          api: requestModel.api,
          provider: requestModel.provider,
          model: requestModel.id,
          stopReason: step < 3 ? "toolUse" : "stop",
          timestamp: Date.now(),
          usage: USAGE_SAMPLE,
        };
        const stream = ai.createAssistantMessageEventStream();
        void Promise.resolve().then(() => {
          stream.push({ type: "done", reason: message.stopReason, message });
          stream.end();
        });
        return stream;
      };
    },
  });
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await handle.dispose();
  };
  t.after(() => dispose());

  await handle.prompt("Read note.txt and check the tool history");
  const journal = path.join(tmpdir(), "pi-desktop-worker-history", "tool-executions", `${created.sessionId}.jsonl`);
  assert.equal(existsSync(journal), true, "the Worker's execution journal was not written");

  const lookup = created.sessionManager
    .getBranch()
    .filter(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "toolResult" &&
        entry.message.toolCallId === "call-history-1",
    )
    .at(-1);
  assert.ok(lookup, "tool_history_get produced no result");
  const text = lookup.message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
  const page = JSON.parse(text);
  assert.ok(
    page.records.some((entry) => entry.toolCallId === "call-read-1" && entry.toolName === "read"),
    `Worker history lookup missed the recorded read: ${text}`,
  );

  await dispose();
  assert.equal(existsSync(journal), false, "the Worker's execution journal was not removed on dispose");
});

test("session multi-agent toggle persists to session jsonl and restores after reopening from disk", (t) => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-persist-"));
  const sessionDir = path.join(agentDir, "sessions");
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const firstManager = SessionManager.create(agentDir, sessionDir);
  firstManager.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() });
  firstManager.appendCustomEntry(MULTI_AGENT_CUSTOM_TYPE, {
    enabled: true,
    lead: { provider: "opencode-go", modelId: "lead-x" },
    worker: { provider: "opencode-go", modelId: "worker-y" },
    askPolicy: "lead-decide",
    autoRework: true,
    maxReworkRounds: 4,
  });
  const sessionFile = firstManager.getSessionFile();
  assert.ok(sessionFile);

  // Reopen the session from disk as sessions.get does after app restart (without live RPC session)
  const reopened = SessionManager.open(sessionFile, sessionDir);
  const restored = readSessionMultiAgentConfig(reopened, agentDir);
  assert.equal(restored.enabled, true);
  assert.deepEqual(restored.lead, { provider: "opencode-go", modelId: "lead-x" });
  assert.deepEqual(restored.worker, { provider: "opencode-go", modelId: "worker-y" });
  assert.equal(restored.askPolicy, "lead-decide");
  assert.equal(restored.maxReworkRounds, 4);
  assert.equal(restored.strictDelegation, false);
});

test("strictDelegation validates, persists, switches prompt text, and manages grep/find/ls activation", async (t) => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-strict-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));

  const initial = readMultiAgentSettings(agentDir);
  assert.equal(initial.config.strictDelegation, false);

  await assert.rejects(
    saveMultiAgentSettings(
      {
        enabled: true,
        worker: { provider: "p1", modelId: "w1" },
        askPolicy: "relay",
        autoRework: true,
        maxReworkRounds: 2,
        strictDelegation: "yes",
      },
      initial.version,
      agentDir,
    ),
    /strictDelegation must be a boolean/,
  );

  const saved = await saveMultiAgentSettings(
    {
      enabled: true,
      worker: { provider: "p1", modelId: "w1" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 2,
      strictDelegation: true,
    },
    initial.version,
    agentDir,
  );
  assert.equal(saved.config.strictDelegation, true);

  const section = formatMultiAgentPromptSection(saved.config);
  assert.ok(section);
  assert.match(section, /STRICT DELEGATION MODE is active/);
  assert.match(section, /read, grep, find, ls, tool_history_get, web_search, web_fetch/);
  assert.doesNotMatch(section, /Do the work yourself by default/);

  const manager = SessionManager.inMemory(agentDir);
  const prompt = new SessionPromptPolicy(false);
  let capturedWorkerTools;
  const fakeRunner = {
    runTask: async (input) => {
      capturedWorkerTools = input.parentActiveTools;
      return {
        workerId: "worker-01",
        agent: "worker",
        title: input.title,
        model: "p1/w1",
        status: "done",
        turn: 1,
        maxReworkRounds: 2,
        summary: "ok",
        changedFiles: [],
        verification: "",
        tokens: 0,
        elapsedMs: 1,
        steps: [],
      };
    },
    disposeParent: async () => {},
  };
  const ext = createMultiAgentExtension(prompt, { agentDir, runner: fakeRunner });
  let activeTools = ["read", "bash", "edit", "write"];
  const registeredTools = new Map();
  const eventHandlers = new Map();
  const commands = new Map();
  const allTools = ["read", "bash", "edit", "write", "grep", "find", "ls", DELEGATE_TASK_TOOL_NAME].map((name) => ({
    name,
  }));
  ext.factory({
    registerCommand: (name, spec) => commands.set(name, spec),
    registerTool: (tool) => registeredTools.set(tool.name, tool),
    getActiveTools: () => activeTools,
    getAllTools: () => allTools,
    setActiveTools: (next) => {
      activeTools = [...next];
    },
    appendEntry: (customType, data) => manager.appendCustomEntry(customType, data),
    appendUsage: () => {},
    on: (ev, fn) => eventHandlers.set(ev, fn),
  });

  const delegateTool = registeredTools.get(DELEGATE_TASK_TOOL_NAME);
  assert.doesNotMatch(delegateTool.description, /Do not delegate what you can finish in a couple of tool calls/);
  assert.doesNotMatch(delegateTool.promptSnippet, /keep greetings, quick lookups/);

  const ctx = { sessionManager: manager, hasUI: false, cwd: agentDir, ui: { notify: () => {} } };
  await eventHandlers.get("session_start")({}, ctx);
  assert.equal(activeTools.includes(DELEGATE_TASK_TOOL_NAME), true);
  assert.equal(activeTools.includes("grep"), true);
  assert.equal(activeTools.includes("find"), true);
  assert.equal(activeTools.includes("ls"), true);
  // Lead AI cannot see bash/edit/write in its tool declarations while strict mode is active.
  assert.equal(activeTools.includes("bash"), false);
  assert.equal(activeTools.includes("edit"), false);
  assert.equal(activeTools.includes("write"), false);

  // Workers still inherit bash/edit/write through delegate_task.
  await delegateTool.execute("call-1", { title: "Check git", task: "run git status" }, undefined, undefined, ctx);
  assert.equal(capturedWorkerTools.includes("bash"), true);
  assert.equal(capturedWorkerTools.includes("edit"), true);
  assert.equal(capturedWorkerTools.includes("write"), true);

  await commands.get("delegate").handler("off", ctx);
  assert.equal(activeTools.includes(DELEGATE_TASK_TOOL_NAME), false);
  assert.equal(activeTools.includes("grep"), false);
  assert.equal(activeTools.includes("find"), false);
  assert.equal(activeTools.includes("ls"), false);
  assert.equal(activeTools.includes("read"), true);
  assert.equal(activeTools.includes("bash"), true);
  assert.equal(activeTools.includes("edit"), true);
  assert.equal(activeTools.includes("write"), true);
});

test("WorkerSessionRunner excludes globally disabled tools from the Worker's allowedTools", async (t) => {
  const preferences = toolPermissionPreferences();
  const previousDisabled = preferences.getDisabledTools();
  t.after(() => preferences.set(previousDisabled));
  preferences.set(["bash", "herdr_list"]);
  const created = [];
  const runner = new WorkerSessionRunner(async (params) => {
    created.push(params);
    return {
      async prompt() {},
      async abort() {},
      subscribe() {
        return () => {};
      },
      getLastAssistantText() {
        return '<handoff>{"status":"done","summary":"ok","changedFiles":[],"verification":"ok"}</handoff>';
      },
      async dispose() {},
    };
  });
  const manager = SessionManager.inMemory(process.cwd());
  const report = await runner.runTask({
    parentSessionId: "sess-global-disabled-worker",
    parentSessionManager: manager,
    cwd: process.cwd(),
    modelRegistry: makeFakeModelRegistry(),
    config: {
      enabled: true,
      worker: { provider: "p1", modelId: "worker-a" },
      askPolicy: "relay",
      autoRework: true,
      maxReworkRounds: 1,
    },
    parentActiveTools: ["read", "bash", "grep", "herdr_list"],
    parentProjectTrusted: true,
    title: "Survey",
    task: "Find X",
  });
  assert.equal(report.status, "done");
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].allowedTools, ["read", "grep"]);
  await runner.disposeParent("sess-global-disabled-worker");
});

test("createSdkWorkerHandle excludes globally disabled tools from the Worker's active declarations", async (t) => {
  const preferences = toolPermissionPreferences();
  const previousDisabled = preferences.getDisabledTools();
  t.after(() => preferences.set(previousDisabled));
  preferences.set(["bash"]);
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-ma-sdk-global-disabled-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  writeFileSync(
    path.join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: "offline-fixture-key" } }),
  );
  const parentServices = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    resourceLoaderOptions: { noSkills: true, noContextFiles: true, noThemes: true, noPromptTemplates: true },
  });
  const snapshot = {
    version: 1,
    revision: 1,
    discoveredAt: new Date().toISOString(),
    components: {},
    defaults: {},
  };
  const runtime = new ToolchainRuntime({
    fetchSnapshot: async () => snapshot,
    resolveProject: async (cwd, intent) => ({
      id: "offline-test",
      inventoryRevision: 1,
      workspaceKey: "ws",
      requirementsHash: "req",
      cwd,
      intent,
      commands: {},
      summary: [],
    }),
  });
  runtime.apply(snapshot);
  let createdSession;
  const handle = await createSdkWorkerHandle({
    cwd: agentDir,
    agentDir,
    modelRegistry: { find: (provider, modelId) => parentServices.modelRuntime.getModel(provider, modelId) },
    workerRef: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
    allowedTools: ["read", "bash", "grep"],
    parentSource: "local",
    parentProjectTrusted: true,
    toolchainRuntime: runtime,
    onSessionCreated: (inner) => {
      createdSession = inner;
    },
  });
  t.after(async () => {
    await handle.dispose();
  });
  assert.ok(createdSession, "worker session should have been created");
  assert.equal(createdSession.getActiveToolNames().includes("read"), true);
  assert.equal(createdSession.getActiveToolNames().includes("bash"), false);
});
