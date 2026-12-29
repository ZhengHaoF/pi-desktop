import assert from "node:assert/strict";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const bundle = await importTestBundle("external-agent-session-mode", {
  packages: "external",
  stdin: {
    resolveDir: import.meta.dirname,
    loader: "ts",
    contents: [
      'export { resolveExternalSessionToolNames, EXTERNAL_WORKER_EXCLUDED_TOOLS, EXTERNAL_WORKER_SYSTEM_RULES } from "./session-mode.ts";',
      'export { AI_FEEDBACK_TOOL_NAME } from "../../shared/ai-feedback.ts";',
      'export { DELEGATE_TASK_TOOL_NAME } from "../../shared/multi-agent.ts";',
    ].join("\n"),
  },
});
const {
  resolveExternalSessionToolNames,
  EXTERNAL_WORKER_EXCLUDED_TOOLS,
  EXTERNAL_WORKER_SYSTEM_RULES,
  AI_FEEDBACK_TOOL_NAME,
  DELEGATE_TASK_TOOL_NAME,
} = bundle;

test("worker mode excludes exactly goal_report, ai_feedback, delegate_task and keeps ask_question", () => {
  assert.deepEqual([...EXTERNAL_WORKER_EXCLUDED_TOOLS].sort(), [
    AI_FEEDBACK_TOOL_NAME,
    DELEGATE_TASK_TOOL_NAME,
    "goal_report",
  ]);
  const names = resolveExternalSessionToolNames("worker", "linux");
  assert.ok(!names.includes("goal_report"));
  assert.ok(!names.includes(AI_FEEDBACK_TOOL_NAME));
  assert.ok(!names.includes(DELEGATE_TASK_TOOL_NAME));
  assert.ok(names.includes("ask_question"));
});

test("worker mode includes the full coding preset plus desktop-layer tools", () => {
  const names = resolveExternalSessionToolNames("worker", "linux");
  for (const expected of ["bash", "read", "edit", "write", "grep", "find", "ls", "codemode", "tool_search"]) {
    assert.ok(names.includes(expected), expected);
  }
  for (const expected of ["todo_write", "browser_tab", "browser_extra", "process_start", "process_wait"]) {
    assert.ok(names.includes(expected), expected);
  }
  assert.ok(!names.includes("powershell"));
});

test("raw mode yields undefined toolNames (desktop defaults apply)", () => {
  assert.equal(resolveExternalSessionToolNames("raw", "win32"), undefined);
  assert.equal(resolveExternalSessionToolNames("raw", "linux"), undefined);
});

test("win32 adds powershell when available, and not when reported unavailable", () => {
  const withTools = resolveExternalSessionToolNames("worker", "win32", [
    { name: "powershell", available: true },
    { name: "bash", available: true },
  ]);
  assert.ok(withTools.includes("powershell"));

  const defaults = resolveExternalSessionToolNames("worker", "win32");
  assert.ok(defaults.includes("powershell"));

  const unavailable = resolveExternalSessionToolNames("worker", "win32", [
    { name: "powershell", available: false },
    { name: "bash", available: true },
  ]);
  assert.ok(!unavailable.includes("powershell"));
});

test("when availableTools is given, unlisted desktop tools are not assumed", () => {
  const names = resolveExternalSessionToolNames("worker", "linux", [
    { name: "bash", available: true },
    { name: "ask_question", available: true },
  ]);
  assert.ok(names.includes("ask_question"));
  assert.ok(!names.includes("browser_tab"));
  assert.ok(!names.includes("process_start"));
  // Coding tools explicitly marked unavailable are dropped by the preset.
  const narrowed = resolveExternalSessionToolNames("worker", "linux", [
    { name: "grep", available: false },
    { name: "ask_question", available: true },
  ]);
  assert.ok(!narrowed.includes("grep"));
});

test("worker system rules cover ask_question, handoff, and answered:null fallback", () => {
  assert.match(EXTERNAL_WORKER_SYSTEM_RULES, /ask_question/);
  assert.match(EXTERNAL_WORKER_SYSTEM_RULES, /<handoff>/);
  assert.match(EXTERNAL_WORKER_SYSTEM_RULES, /answered:null/);
  assert.match(EXTERNAL_WORKER_SYSTEM_RULES, /needs_input/);
  assert.match(EXTERNAL_WORKER_SYSTEM_RULES, /reversible/);
});
