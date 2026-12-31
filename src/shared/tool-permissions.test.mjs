import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  DEFAULT_TOOL_PERMISSION_SETTINGS,
  HERDR_TOOL_NAMES,
  TOOL_PERMISSION_GROUPS,
  TOOL_PERMISSION_TOOL_NAMES,
  getGroupToggleState,
  getToolPermissionGroup,
  isToolGloballyDisabled,
  normalizeToolPermissionSettings,
  setToolDisabled,
  setToolsDisabled,
} from "./tool-permissions.ts";

const groupNames = (id) => getToolPermissionGroup(id).tools.map((tool) => tool.name);

test("catalog covers every local tool group with the expected tools in order", () => {
  assert.deepEqual(
    TOOL_PERMISSION_GROUPS.map((group) => group.id),
    ["files", "shell", "orchestration", "browser", "desktop", "search", "herdr"],
  );
  assert.deepEqual(groupNames("files"), ["read", "grep", "find", "ls", "edit", "write"]);
  assert.deepEqual(groupNames("shell"), [
    "bash",
    "powershell",
    "process_start",
    "process_list",
    "process_read",
    "process_wait",
    "process_write",
    "process_stop",
    "process_restart",
    "static_serve_start",
    "static_serve_list",
    "static_serve_stop",
  ]);
  assert.deepEqual(groupNames("orchestration"), [
    "codemode",
    "tool_search",
    "delegate_task",
    "ai_feedback",
    "ask_question",
    "todo_write",
    "goal_report",
    "pdf_preview",
    "transfer_file",
  ]);
  assert.deepEqual(groupNames("browser"), [
    "browser_tab",
    "browser_inspect",
    "browser_pointer",
    "browser_input",
    "browser_request_user_help",
    "browser_js",
    "browser_extra",
  ]);
  assert.deepEqual(groupNames("desktop"), [
    "desktop_screenshot",
    "desktop_observe",
    "desktop_pointer",
    "desktop_input",
    "desktop_app",
  ]);
  assert.deepEqual(groupNames("search"), ["web_search", "web_fetch"]);
  assert.deepEqual(groupNames("herdr"), [...HERDR_TOOL_NAMES]);
  // No duplicates across the whole catalog, flat list matches group order.
  assert.equal(new Set(TOOL_PERMISSION_TOOL_NAMES).size, TOOL_PERMISSION_TOOL_NAMES.length);
  assert.deepEqual(
    TOOL_PERMISSION_TOOL_NAMES,
    TOOL_PERMISSION_GROUPS.flatMap((group) => group.tools.map((tool) => tool.name)),
  );
});

test("every group and tool carries an i18n label key with an English fallback", () => {
  for (const group of TOOL_PERMISSION_GROUPS) {
    assert.equal(group.labelKey, `settings.toolPermissions.groups.${group.id}`);
    assert.ok(group.labelFallback.length > 0, group.id);
    for (const tool of group.tools) {
      assert.equal(tool.labelKey, `settings.toolPermissions.tools.${tool.name}`);
      assert.ok(tool.labelFallback.length > 0, tool.name);
    }
  }
});

test("only powershell is platform-flagged, as win32-only", () => {
  for (const group of TOOL_PERMISSION_GROUPS) {
    for (const tool of group.tools) {
      if (tool.name === "powershell") assert.equal(tool.platform, "win32");
      else assert.equal(tool.platform, undefined, tool.name);
    }
  }
});

test("herdr names match the Agent Host canonical list", () => {
  assert.deepEqual(
    [...HERDR_TOOL_NAMES],
    [
      "herdr_status",
      "herdr_list",
      "herdr_workspace_create",
      "herdr_tab_create",
      "herdr_tab_focus",
      "herdr_tab_rename",
      "herdr_pane_split",
      "herdr_pane_read",
      "herdr_agent_start",
      "herdr_agent_prompt",
      "herdr_agent_wait",
      "herdr_agent_keys",
      "herdr_agent_explain",
      "herdr_pane_process_info",
      "herdr_pane_wait_for_output",
      "herdr_workspace_focus",
      "herdr_workspace_rename",
      "herdr_workspace_close",
      "herdr_pane_focus",
      "herdr_pane_rename",
      "herdr_pane_close",
      "herdr_agent_focus",
      "herdr_agent_rename",
      "herdr_agent_close",
    ],
  );
});

test("browser group matches CORE_EXPOSED_BROWSER_TOOLS in the Agent Host source", () => {
  // Shared code cannot import the Host, so pin the literal list against the
  // Host source text instead of duplicating the import graph in a unit test.
  const source = readFileSync(path.join(import.meta.dirname, "..", "agent-host", "browser-tools.ts"), "utf8");
  const match = source.match(/CORE_EXPOSED_BROWSER_TOOLS = \[([\s\S]*?)\] as const/);
  assert.ok(match, "CORE_EXPOSED_BROWSER_TOOLS not found in browser-tools.ts");
  const hostNames = [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]);
  assert.deepEqual(groupNames("browser"), hostNames);
});

test("defaults allow every local tool and normalization dedupes, sorts and trims", () => {
  assert.deepEqual(DEFAULT_TOOL_PERMISSION_SETTINGS, { version: 1, disabledTools: [] });
  assert.deepEqual(normalizeToolPermissionSettings(undefined), { version: 1, disabledTools: [] });
  assert.deepEqual(normalizeToolPermissionSettings(null), { version: 1, disabledTools: [] });
  assert.deepEqual(normalizeToolPermissionSettings({}), { version: 1, disabledTools: [] });
  assert.deepEqual(normalizeToolPermissionSettings({ version: 99, disabledTools: "read" }), {
    version: 1,
    disabledTools: [],
  });
  assert.deepEqual(
    normalizeToolPermissionSettings({ disabledTools: [" write ", "read", "read", "", 42, null, "bash"] }),
    { version: 1, disabledTools: ["bash", "read", "write"] },
  );
  assert.deepEqual(normalizeToolPermissionSettings(["grep", "grep"]), { version: 1, disabledTools: ["grep"] });
  // Normalizing a normalized value is a fixed point and returns fresh arrays.
  const once = normalizeToolPermissionSettings({ disabledTools: ["read"] });
  const twice = normalizeToolPermissionSettings(once);
  assert.deepEqual(twice, once);
  assert.notEqual(twice.disabledTools, once.disabledTools);
});

test("isToolGloballyDisabled accepts settings objects and raw lists", () => {
  const settings = { version: 1, disabledTools: ["bash"] };
  assert.equal(isToolGloballyDisabled(settings, "bash"), true);
  assert.equal(isToolGloballyDisabled(settings, "read"), false);
  assert.equal(isToolGloballyDisabled(["bash"], "bash"), true);
  assert.equal(isToolGloballyDisabled([], "bash"), false);
  assert.equal(isToolGloballyDisabled(DEFAULT_TOOL_PERMISSION_SETTINGS, "bash"), false);
});

test("setToolDisabled and setToolsDisabled are immutable and normalized", () => {
  const base = { version: 1, disabledTools: ["read"] };
  const disabled = setToolDisabled(base, "bash", true);
  assert.deepEqual(disabled, { version: 1, disabledTools: ["bash", "read"] });
  assert.deepEqual(base, { version: 1, disabledTools: ["read"] });
  assert.deepEqual(setToolDisabled(disabled, "bash", false), base);
  assert.deepEqual(setToolDisabled(base, "read", true), base);
  assert.deepEqual(setToolsDisabled(base, ["grep", "find", "read"], true), {
    version: 1,
    disabledTools: ["find", "grep", "read"],
  });
  assert.deepEqual(setToolsDisabled(base, ["read", "missing"], false), { version: 1, disabledTools: [] });
  // Unknown (forward-compatible) tool names are preserved, not rejected.
  assert.deepEqual(setToolDisabled(base, "mcp__future__tool", true).disabledTools, ["mcp__future__tool", "read"]);
});

test("group toggle state reports on, off and mixed", () => {
  const none = { version: 1, disabledTools: [] };
  assert.equal(getGroupToggleState(none, "files"), "on");
  assert.equal(getGroupToggleState(none, "herdr"), "on");
  const oneOff = setToolDisabled(none, "read", true);
  assert.equal(getGroupToggleState(oneOff, "files"), "mixed");
  assert.equal(getGroupToggleState(oneOff, "shell"), "on");
  const allFiles = setToolsDisabled(none, groupNames("files"), true);
  assert.equal(getGroupToggleState(allFiles, "files"), "off");
  // Disabling tools outside the group does not affect its state.
  const shellOnly = setToolsDisabled(none, groupNames("shell"), true);
  assert.equal(getGroupToggleState(shellOnly, "shell"), "off");
  assert.equal(getGroupToggleState(shellOnly, "files"), "on");
  // Herdr group folds to off only when every herdr tool is disabled.
  assert.equal(getGroupToggleState(setToolDisabled(none, "herdr_status", true), "herdr"), "mixed");
  assert.throws(() => getGroupToggleState(none, "nope"), /Unknown tool permission group/);
});
