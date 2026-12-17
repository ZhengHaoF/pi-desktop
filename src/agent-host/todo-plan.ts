/**
 * Plan (todo) state derived from the current branch.
 *
 * The source of truth is the newest successful `todo_write` tool result on the
 * branch — not a snapshot the renderer keeps. Two reasons:
 * - History pages retain only the newest turns and compaction drops entries
 *   from the model context, so a renderer scanning messages would lose the plan
 *   while the transcript still shows one.
 * - `SessionManager.getBranch()` returns the raw branch *including* entries
 *   compaction summarized away, so scanning it stays correct; and because it
 *   walks parent links from the current leaf, switching branches makes the plan
 *   automatically follow that branch's last write.
 */
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "../shared/types.ts";
import {
  readTodoPlanDetails,
  TODO_CLEAR_CUSTOM_TYPE,
  TODO_WRITE_TOOL_NAME,
  type TodoItem,
  type TodoPlan,
} from "../shared/todo-plan.ts";

export {
  MAX_TODO_CONTENT_LENGTH,
  MAX_TODO_ITEMS,
  TODO_CLEAR_CUSTOM_TYPE,
  TODO_NUDGE_CUSTOM_TYPE,
  TODO_WRITE_TOOL_NAME,
  isTodoStatus,
  readTodoItems,
  summarizeTodoItems,
} from "../shared/todo-plan.ts";
export type { TodoItem, TodoPlan, TodoStatus } from "../shared/todo-plan.ts";

/**
 * The plan this branch currently shows: the newest successful write or user
 * clear wins, and an empty write clears it. `null` means the panel stays hidden.
 */
export function readTodoPlan(path: readonly SessionEntry[]): TodoPlan | null {
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const entry = path[index];
    if (entry.type === "custom" && entry.customType === TODO_CLEAR_CUSTOM_TYPE) return null;
    if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
    const message = entry.message;
    if (message.toolName !== TODO_WRITE_TOOL_NAME || message.isError) continue;
    return readTodoPlanDetails(message.details) ?? null;
  }
  return null;
}

/** Branch-scoped read for callers holding a session manager. */
export function readSessionTodoPlan(manager: Pick<SessionManager, "getBranch">): TodoPlan | null {
  return readTodoPlan(manager.getBranch() as SessionEntry[]);
}

/**
 * Concise live checklist reminder injected only while a plan has unfinished
 * items, costing zero prompt tokens when empty or 100% completed.
 */
export function formatTodoPromptSection(plan: TodoPlan | null): string | null {
  if (!plan || plan.items.length === 0) return null;
  if (plan.items.every((item) => item.status === "completed")) return null;
  const mark = (status: TodoItem["status"]) =>
    status === "completed" ? "[x]" : status === "in_progress" ? "[~]" : "[ ]";
  return [
    `Current live checklist visible to the user (${plan.completed}/${plan.items.length} completed):`,
    ...plan.items.map((item, idx) => `${idx + 1}. ${mark(item.status)} ${item.content}`),
    `Keep this checklist accurate as you progress, and before ending your final reply, call ${TODO_WRITE_TOOL_NAME} to mark all finished items completed (or pass todos: [] to clear obsolete items) unless work is genuinely blocked or waiting on user input.`,
  ].join("\n");
}

/** Keeps the session prompt policy synchronized with the branch's todo plan. */
export function syncTodoPromptSection(
  prompt: { setTodoSection(section: string | null): void },
  manager: Pick<SessionManager, "getBranch">,
): TodoPlan | null {
  const plan = readSessionTodoPlan(manager);
  prompt.setTodoSection(formatTodoPromptSection(plan));
  return plan;
}
