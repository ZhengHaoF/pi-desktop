/**
 * External-session mode resolution (Stage 3b): how `toolNames` is chosen for
 * sessions created through the external-agent plane. `agent.new` interprets
 * an explicit `toolNames` array as the session's requested tool selection
 * (persisted via the session tool store; extension tools join through
 * `withExtensionTools`), while `undefined` leaves desktop defaults in place.
 */
import { AI_FEEDBACK_TOOL_NAME } from "../../shared/ai-feedback.ts";
import { DELEGATE_TASK_TOOL_NAME } from "../../shared/multi-agent.ts";
import { getToolNamesForPreset, type ToolEntry } from "../../shared/tool-presets.ts";
import { MANAGED_PROCESS_TOOL_NAMES } from "../managed-process/tool-names.ts";

export type ExternalSessionMode = "worker" | "raw";

/**
 * Tools a worker-mode session must never expose: `goal_report` and
 * `ai_feedback` belong to the owning (parent) session's reporting loop, and
 * `delegate_task` would let an external worker spawn further workers.
 * `ask_question` is deliberately KEPT (unlike in-process multi-agent
 * Workers): externally delegated sessions are normal desktop sessions whose
 * questions surface through the shared pending-approval broadcast.
 */
export const EXTERNAL_WORKER_EXCLUDED_TOOLS: readonly string[] = [
  "goal_report",
  AI_FEEDBACK_TOOL_NAME,
  DELEGATE_TASK_TOOL_NAME,
];

/** Desktop custom tools a worker needs regardless of the coding preset. */
export const EXTERNAL_WORKER_DESKTOP_TOOLS: readonly string[] = ["ask_question", "todo_write"];

/**
 * Browser tools normally registered by the desktop session tool layer
 * (mirrors `CORE_EXPOSED_BROWSER_TOOLS` in `../browser-tools.ts`). They are
 * named explicitly so an explicit worker `toolNames` selection does not
 * deactivate tools that the desktop layer registers as custom tools;
 * execution remains gated by the browser capability lease at call time.
 */
export const EXTERNAL_WORKER_BROWSER_TOOLS: readonly string[] = [
  "browser_tab",
  "browser_inspect",
  "browser_pointer",
  "browser_input",
  "browser_request_user_help",
  "browser_js",
  "browser_extra",
];

/** Managed-process tools normally registered by the desktop session layer. */
export const EXTERNAL_WORKER_PROCESS_TOOLS: readonly string[] = [...MANAGED_PROCESS_TOOL_NAMES];

export const EXTERNAL_WORKER_DESKTOP_TOOL_NAMES: readonly string[] = [
  ...EXTERNAL_WORKER_DESKTOP_TOOLS,
  ...EXTERNAL_WORKER_BROWSER_TOOLS,
  ...EXTERNAL_WORKER_PROCESS_TOOLS,
];

/**
 * System rules appended (via the initial/follow-up prompt text) to every
 * worker-mode delegated session. Externally delegated workers are ordinary
 * sidebar-visible sessions, so the "who decides" rules differ from the
 * headless multi-agent protocol: they may ask through `ask_question`, but
 * must finish with a machine-readable handoff.
 */
export const EXTERNAL_WORKER_SYSTEM_RULES = [
  "External-agent worker rules:",
  "- Do not ask the user directly outside ask_question; use ask_question when a decision is genuinely needed, and remember the desktop user / external caller may answer it.",
  "- End your final reply with the <handoff> block (status/summary/evidence/changedFiles/verification/question).",
  '- If ask_question returns answered:null (nobody answered in time), decide yourself when the choice is reversible; otherwise finish with status "needs_input" and concrete options in "question".',
].join("\n");

export function isExternalSessionMode(value: unknown): value is ExternalSessionMode {
  return value === "worker" || value === "raw";
}

function isAvailable(tools: readonly ToolEntry[] | undefined, name: string): boolean {
  if (!tools) return true;
  const entry = tools.find((tool) => tool.name === name);
  return entry !== undefined && entry.available !== false;
}

/**
 * Resolve the `toolNames` to pass to `agent.new` for an external session.
 *
 * - `raw`: returns `undefined` — the caller must omit `toolNames` so desktop
 *   defaults apply exactly as for a UI-created session.
 * - `worker`: the full coding preset (`getToolNamesForPreset("full", …)`)
 *   minus `EXTERNAL_WORKER_EXCLUDED_TOOLS`, plus `powershell` on win32 when
 *   available, plus the desktop-layer tools (ask_question, todo_write,
 *   browser, managed-process) that are normally registered for desktop
 *   sessions. When `availableTools` is supplied, optional tools are only
 *   included when listed there as available; when omitted, the desktop
 *   layer's normal registrations are assumed present (unregistered names
 *   stay inert until the corresponding feature registers them).
 */
export function resolveExternalSessionToolNames(
  mode: ExternalSessionMode,
  platform: string,
  availableTools?: readonly ToolEntry[],
): string[] | undefined {
  if (mode === "raw") return undefined;
  const excluded = new Set(EXTERNAL_WORKER_EXCLUDED_TOOLS);
  const names = new Set<string>();
  for (const name of getToolNamesForPreset("full", availableTools)) {
    if (!excluded.has(name)) names.add(name);
  }
  if (platform === "win32" && isAvailable(availableTools, "powershell")) {
    names.add("powershell");
  }
  for (const name of EXTERNAL_WORKER_DESKTOP_TOOL_NAMES) {
    if (excluded.has(name)) continue;
    if (availableTools && !isAvailable(availableTools, name)) continue;
    names.add(name);
  }
  return [...names];
}
