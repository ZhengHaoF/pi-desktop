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
import { readTodoPlanDetails, TODO_WRITE_TOOL_NAME, type TodoPlan } from "../shared/todo-plan.ts";

export {
  MAX_TODO_CONTENT_LENGTH,
  MAX_TODO_ITEMS,
  TODO_WRITE_TOOL_NAME,
  isTodoStatus,
  readTodoItems,
  summarizeTodoItems,
} from "../shared/todo-plan.ts";
export type { TodoItem, TodoPlan, TodoStatus } from "../shared/todo-plan.ts";

/**
 * The plan this branch currently shows: the newest successful write wins, and
 * an empty write clears it. `null` means the panel stays hidden.
 */
export function readTodoPlan(path: readonly SessionEntry[]): TodoPlan | null {
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const entry = path[index];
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
