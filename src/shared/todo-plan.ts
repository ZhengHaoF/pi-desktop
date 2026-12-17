import type { TodoPlanItem, TodoPlanState } from "./types.ts";

export const TODO_WRITE_TOOL_NAME = "todo_write";
export const TODO_CLEAR_CUSTOM_TYPE = "pi-desktop-todo-cleared";
export const TODO_NUDGE_CUSTOM_TYPE = "pi-desktop-todo-nudge";
export const MAX_TODO_ITEMS = 20;
export const MAX_TODO_CONTENT_LENGTH = 500;

export type TodoStatus = TodoPlanItem["status"];
export type TodoItem = TodoPlanItem;
export type TodoPlan = TodoPlanState;

export function isTodoStatus(value: unknown): value is TodoStatus {
  return value === "pending" || value === "in_progress" || value === "completed";
}

/** Normalizes model-supplied items; throws on anything unusable. */
export function readTodoItems(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) throw new Error("todos must be an array of {content, status} objects");
  if (value.length > MAX_TODO_ITEMS) throw new Error(`todos must contain at most ${MAX_TODO_ITEMS} items`);
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error(`todos[${index}] must be an object`);
    const { content, status } = entry as { content?: unknown; status?: unknown };
    if (typeof content !== "string" || !content.trim())
      throw new Error(`todos[${index}].content must be a non-empty string`);
    if (!isTodoStatus(status)) throw new Error(`todos[${index}].status must be pending, in_progress or completed`);
    return { content: content.trim().slice(0, MAX_TODO_CONTENT_LENGTH), status };
  });
}

/** `null` means "no plan" — an empty write clears the panel. */
export function summarizeTodoItems(items: TodoItem[]): TodoPlan | null {
  if (items.length === 0) return null;
  return { items, completed: items.filter((item) => item.status === "completed").length };
}

/** Parses persisted or live tool details, ignoring malformed or oversized plans. */
export function readTodoPlanDetails(details: unknown): TodoPlan | null | undefined {
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const raw = (details as { todos?: unknown }).todos;
  if (!Array.isArray(raw) || raw.length > MAX_TODO_ITEMS) return undefined;
  const items: TodoItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const { content, status } = entry as { content?: unknown; status?: unknown };
    if (typeof content !== "string" || !content.trim() || content.trim().length > MAX_TODO_CONTENT_LENGTH)
      return undefined;
    if (!isTodoStatus(status)) return undefined;
    items.push({ content: content.trim(), status });
  }
  return summarizeTodoItems(items);
}

export function readTodoPlanResult(result: unknown): TodoPlan | null | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const { details, isError } = result as { details?: unknown; isError?: unknown };
  if (isError === true) return undefined;
  return readTodoPlanDetails(details);
}
