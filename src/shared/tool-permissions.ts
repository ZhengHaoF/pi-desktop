import { AI_FEEDBACK_TOOL_NAME } from "./ai-feedback.ts";
import { DELEGATE_TASK_TOOL_NAME } from "./multi-agent.ts";
import { ORCHESTRATION_TOOL_NAMES } from "./orchestration-tools.ts";
import { TODO_WRITE_TOOL_NAME } from "./todo-plan.ts";
import { WEB_SEARCH_TOOL_NAMES } from "./web-search.ts";
import { COMPUTER_USE_TOOL_NAMES } from "./computer-use.ts";

/**
 * Grouped local-tool permission catalog (deny-list model).
 *
 * The persisted settings are a list of globally disabled local Agent tools;
 * an empty list means every catalogued tool is allowed. This layer is only
 * one gate among several — it never replaces the channel default (no tools),
 * MCP first-use approval, the web-search opt-in, the browser policy engine,
 * or the AI-feedback / multi-agent feature gates in the Agent Host.
 *
 * Shared code may not import Agent-Host modules (see
 * scripts/architecture-checker.mjs), so tool names whose canonical constants
 * live in the Host are listed literally here and guarded by unit tests. The
 * Herdr names are the exception: their canonical list is defined in this
 * file and re-exported by `src/agent-host/herdr/tool-names.ts`, keeping a
 * single source of truth.
 */

export type ToolPermissionGroupId = "files" | "shell" | "orchestration" | "browser" | "desktop" | "search" | "herdr";

export interface ToolPermissionToolDescriptor {
  readonly name: string;
  readonly labelKey: string;
  readonly labelFallback: string;
  /** Set only when the tool exists on one platform (currently PowerShell on win32). */
  readonly platform?: "win32";
}

export interface ToolPermissionGroupDescriptor {
  readonly id: ToolPermissionGroupId;
  readonly labelKey: string;
  readonly labelFallback: string;
  readonly tools: readonly ToolPermissionToolDescriptor[];
}

export interface ToolPermissionSettings {
  version: 1;
  disabledTools: string[];
}

export const TOOL_PERMISSION_SETTINGS_VERSION = 1 as const;

/** Unset permissions: nothing disabled, i.e. every local tool allowed. */
export const DEFAULT_TOOL_PERMISSION_SETTINGS: ToolPermissionSettings = {
  version: TOOL_PERMISSION_SETTINGS_VERSION,
  disabledTools: [],
};

/** Canonical Herdr tool names. Re-exported by `src/agent-host/herdr/tool-names.ts`. */
export const HERDR_TOOL_NAMES = [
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
] as const;

const TOOL_LABEL_FALLBACKS: Readonly<Record<string, string>> = {
  read: "Read",
  grep: "Grep",
  find: "Find",
  ls: "List files",
  edit: "Edit",
  write: "Write",
  bash: "Bash",
  powershell: "PowerShell",
  codemode: "Codemode",
  tool_search: "Tool search",
  delegate_task: "Delegate task",
  ai_feedback: "AI feedback",
  ask_question: "Ask question",
  todo_write: "Todo write",
  goal_report: "Goal report",
  pdf_preview: "PDF preview",
  transfer_file: "Transfer file",
  web_search: "Web search",
  web_fetch: "Web fetch",
};

function tool(name: string, platform?: "win32"): ToolPermissionToolDescriptor {
  return Object.freeze({
    name,
    labelKey: `settings.toolPermissions.tools.${name}`,
    labelFallback: TOOL_LABEL_FALLBACKS[name] ?? name,
    ...(platform ? { platform } : {}),
  });
}

function group(
  id: ToolPermissionGroupId,
  labelFallback: string,
  tools: readonly ToolPermissionToolDescriptor[],
): ToolPermissionGroupDescriptor {
  return Object.freeze({
    id,
    labelKey: `settings.toolPermissions.groups.${id}`,
    labelFallback,
    tools: Object.freeze([...tools]),
  });
}

// Managed-process and static-hosting names mirror
// src/agent-host/managed-process/tool-names.ts and
// src/agent-host/static-hosting/tool-names.ts (Host constants are not
// importable from shared); the unit tests pin them.
const MANAGED_PROCESS_TOOL_NAMES = [
  "process_start",
  "process_list",
  "process_read",
  "process_wait",
  "process_write",
  "process_stop",
  "process_restart",
] as const;
const STATIC_HOSTING_TOOL_NAMES = ["static_serve_start", "static_serve_list", "static_serve_stop"] as const;

// The 7 core tools exposed to the model; mirrors CORE_EXPOSED_BROWSER_TOOLS
// in src/agent-host/browser-tools.ts (pinned by unit test).
const CORE_BROWSER_TOOL_NAMES = [
  "browser_tab",
  "browser_inspect",
  "browser_pointer",
  "browser_input",
  "browser_request_user_help",
  "browser_js",
  "browser_extra",
] as const;

export const TOOL_PERMISSION_GROUPS: readonly ToolPermissionGroupDescriptor[] = Object.freeze([
  group(
    "files",
    "Files",
    ["read", "grep", "find", "ls", "edit", "write"].map((name) => tool(name)),
  ),
  group("shell", "Shell", [
    tool("bash"),
    tool("powershell", "win32"),
    ...MANAGED_PROCESS_TOOL_NAMES.map((name) => tool(name)),
    ...STATIC_HOSTING_TOOL_NAMES.map((name) => tool(name)),
  ]),
  group("orchestration", "Orchestration", [
    // ORCHESTRATION_TOOL_NAMES is ["codemode", "tool_search"].
    ...ORCHESTRATION_TOOL_NAMES.map((name) => tool(name)),
    tool(DELEGATE_TASK_TOOL_NAME),
    tool(AI_FEEDBACK_TOOL_NAME),
    tool("ask_question"),
    tool(TODO_WRITE_TOOL_NAME),
    tool("goal_report"),
    tool("pdf_preview"),
    tool("transfer_file"),
  ]),
  group(
    "browser",
    "Browser",
    CORE_BROWSER_TOOL_NAMES.map((name) => tool(name)),
  ),
  group(
    "desktop",
    "Computer Use",
    COMPUTER_USE_TOOL_NAMES.map((name) => tool(name)),
  ),
  group(
    "search",
    "Web search",
    WEB_SEARCH_TOOL_NAMES.map((name) => tool(name)),
  ),
  group(
    "herdr",
    "Herdr",
    HERDR_TOOL_NAMES.map((name) => tool(name)),
  ),
]);

/** Every catalogued tool name, in group/catalog order, without duplicates. */
export const TOOL_PERMISSION_TOOL_NAMES: readonly string[] = Object.freeze(
  TOOL_PERMISSION_GROUPS.flatMap((entry) => entry.tools.map((descriptor) => descriptor.name)),
);

export function getToolPermissionGroup(groupId: ToolPermissionGroupId): ToolPermissionGroupDescriptor | undefined {
  return TOOL_PERMISSION_GROUPS.find((entry) => entry.id === groupId);
}

export type ToolPermissionGroupToggleState = "on" | "off" | "mixed";

/**
 * Tolerant reader for persisted/untrusted values: keeps only non-empty
 * string entries, trims, deduplicates and sorts. Strict RPC/persistence
 * validation (rejecting non-string entries) happens at those boundaries;
 * this helper never throws and always yields a well-formed settings object.
 */
export function normalizeToolPermissionSettings(value: unknown): ToolPermissionSettings {
  const raw: unknown = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? (value as { disabledTools?: unknown }).disabledTools
      : undefined;
  const names = new Set<string>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry !== "string") continue;
      const name = entry.trim();
      if (name) names.add(name);
    }
  }
  return { version: TOOL_PERMISSION_SETTINGS_VERSION, disabledTools: [...names].sort() };
}

export function isToolGloballyDisabled(
  settings: ToolPermissionSettings | readonly string[],
  toolName: string,
): boolean {
  const disabledTools = Array.isArray(settings) ? settings : (settings as ToolPermissionSettings).disabledTools;
  return disabledTools.includes(toolName);
}

/** Returns a new normalized settings object with one tool enabled/disabled. */
export function setToolDisabled(
  settings: ToolPermissionSettings,
  toolName: string,
  disabled: boolean,
): ToolPermissionSettings {
  return setToolsDisabled(settings, [toolName], disabled);
}

/** Returns a new normalized settings object with many tools enabled/disabled. */
export function setToolsDisabled(
  settings: ToolPermissionSettings,
  toolNames: readonly string[],
  disabled: boolean,
): ToolPermissionSettings {
  const names = new Set(settings.disabledTools);
  for (const rawName of toolNames) {
    const name = rawName.trim();
    if (!name) continue;
    if (disabled) names.add(name);
    else names.delete(name);
  }
  return { version: TOOL_PERMISSION_SETTINGS_VERSION, disabledTools: [...names].sort() };
}

/**
 * Aggregate switch state for a group: "on" when no catalogued tool in the
 * group is disabled, "off" when every one is, otherwise "mixed". Platform
 * filtering (e.g. hiding PowerShell off win32) is the caller's concern.
 */
export function getGroupToggleState(
  settings: ToolPermissionSettings,
  groupId: ToolPermissionGroupId,
): ToolPermissionGroupToggleState {
  const descriptor = getToolPermissionGroup(groupId);
  if (!descriptor) throw new Error(`Unknown tool permission group: ${groupId}`);
  const disabled = new Set(settings.disabledTools);
  let disabledCount = 0;
  for (const entry of descriptor.tools) {
    if (disabled.has(entry.name)) disabledCount += 1;
  }
  if (disabledCount === 0) return "on";
  if (disabledCount === descriptor.tools.length) return "off";
  return "mixed";
}
