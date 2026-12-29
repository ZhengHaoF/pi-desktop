/**
 * The model-facing `todo_write` tool: a whole-list plan the user watches while
 * the agent works.
 *
 * Write-whole-list beats add/toggle: it is idempotent, the model never has to
 * remember item ids, and a repeated write cannot drift from what is on screen.
 * The list lives in the tool result's `details`, so the panel state follows the
 * branch (see todo-plan.ts) and no extra storage or protocol is involved.
 */
import { defineTool, type InlineExtension, type SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { GoalState, SessionEntry } from "../shared/types.ts";
import { readSessionGoalState } from "./goal-state.ts";
import type { SessionPromptPolicy } from "./session-prompt-policy.ts";
import type { TodoItem } from "./todo-plan.ts";
import { readTodoPlanDetails } from "../shared/todo-plan.ts";
import {
  MAX_TODO_CONTENT_LENGTH,
  MAX_TODO_ITEMS,
  TODO_NUDGE_CUSTOM_TYPE,
  TODO_WRITE_TOOL_NAME,
  readTodoItems,
  readTodoPlan,
  syncTodoPromptSection,
} from "./todo-plan.ts";

export { TODO_WRITE_TOOL_NAME } from "./todo-plan.ts";

export interface TodoWriteDetails {
  todos: TodoItem[];
}

const TodoItemSchema = Type.Object({
  content: Type.String({
    maxLength: MAX_TODO_CONTENT_LENGTH,
    description: "Imperative one-line description of the step, for example “Add the retry wrapper”",
  }),
  status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")], {
    description: "pending = not started, in_progress = working on it now, completed = done and verified",
  }),
});

/** `- [x] done` / `- [~] now` / `- [ ] later`: one line per item, no decoration. */
export function formatTodoList(items: TodoItem[]): string {
  if (items.length === 0) return "Plan cleared.";
  const mark = (status: TodoItem["status"]) =>
    status === "completed" ? "[x]" : status === "in_progress" ? "[~]" : "[ ]";
  const done = items.filter((item) => item.status === "completed").length;
  return [
    `Plan (${done}/${items.length} completed):`,
    ...items.map((item) => `- ${mark(item.status)} ${item.content}`),
  ].join("\n");
}

export function createTodoWriteTool() {
  return defineTool({
    name: TODO_WRITE_TOOL_NAME,
    label: "Plan",
    description:
      "Record or update the plan for the current task as a whole list. Call it with the complete list every time: items you omit are dropped, and an empty list clears the plan. Use it for multi-step work the user should be able to follow.",
    promptSnippet: "Track a multi-step plan the user can watch",
    promptGuidelines: [
      "Use todo_write only for work with several distinct steps the user should see progressing; do not turn a single edit or quick answer into a checklist.",
      "When calling tools in a turn, include todo_write in the same parallel tool batch as your next step rather than spending an extra round-trip on todo_write alone.",
      "Mark at most one item in_progress before starting it, and mark each step completed promptly once verified — not when merely attempted.",
      "Always finalize before your final reply: mark all finished items completed in todo_write (or pass todos: [] to clear) rather than leaving an active checklist stuck in_progress when handing back to the user.",
      "Send the full list on every call; never send only the changed item.",
    ],
    executionMode: "parallel",
    parameters: Type.Object({
      todos: Type.Array(TodoItemSchema, {
        maxItems: MAX_TODO_ITEMS,
        description: "The complete plan, in execution order. Empty clears the plan.",
      }),
    }),
    async execute(_toolCallId, params) {
      let items: TodoItem[];
      try {
        items = readTodoItems(params.todos);
      } catch (error) {
        throw error instanceof Error ? error : new Error(String(error));
      }
      return {
        content: [{ type: "text" as const, text: formatTodoList(items) }],
        details: { todos: items } satisfies TodoWriteDetails,
      };
    },
  });
}

export interface TodoBeforeSettleInput {
  path: readonly SessionEntry[];
  goalState: GoalState | null;
  previousEntries?: readonly SessionBoundaryDraft[];
}

export interface TodoBeforeSettleDecision {
  entries: SessionBoundaryDraft[];
  continue: true;
}

function normalizeTodoSnapshotKey(details: unknown): string | null {
  const plan = readTodoPlanDetails(details);
  if (plan === undefined) return null;
  if (plan === null) return "[]";
  return JSON.stringify(plan.items.map((item) => [item.content, item.status]));
}

function isSyntheticZeroTokenStop(message: { role?: unknown; stopReason?: unknown; usage?: unknown }): boolean {
  if (message.role !== "assistant" || message.stopReason !== "stop") return false;
  const usage = message.usage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return false;
  return (usage as { totalTokens?: unknown }).totalTokens === 0;
}

/**
 * Gently reminds the model once per user turn if it updated `todo_write`
 * during this turn and stopped with an `in_progress` step still hanging open.
 */
export function decideTodoBeforeSettle({
  path,
  goalState,
  previousEntries = [],
}: TodoBeforeSettleInput): TodoBeforeSettleDecision | null {
  if (goalState?.status === "working") return null;
  if (previousEntries.some((entry) => entry.type === "custom" && entry.customType === TODO_NUDGE_CUSTOM_TYPE)) {
    return null;
  }
  const plan = readTodoPlan(path);
  if (!plan || plan.items.length === 0) return null;
  const activeCount = plan.items.filter((item) => item.status === "in_progress").length;
  if (activeCount === 0) return null;

  let calledTodoThisTurn = false;
  let alreadyNudgedThisTurn = false;
  let checkedLastAssistant = false;
  let trailingToolsEnded = false;
  let prevTrailingTodoKey: string | null = null;
  let hasTrailingRepeatedTodo = false;
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const entry = path[index];
    if (entry.type === "custom" && entry.customType === TODO_NUDGE_CUSTOM_TYPE) {
      alreadyNudgedThisTurn = true;
    }
    if (entry.type !== "message") continue;
    if (entry.message.role === "user") break;
    if (!checkedLastAssistant && entry.message.role === "assistant") {
      checkedLastAssistant = true;
      if (isSyntheticZeroTokenStop(entry.message)) return null;
    }
    if (entry.message.role === "toolResult") {
      const isTodoOk = entry.message.toolName === TODO_WRITE_TOOL_NAME && !entry.message.isError;
      if (isTodoOk) calledTodoThisTurn = true;
      if (!trailingToolsEnded) {
        if (isTodoOk) {
          const key = normalizeTodoSnapshotKey(entry.message.details);
          if (key !== null && prevTrailingTodoKey === key) hasTrailingRepeatedTodo = true;
          prevTrailingTodoKey = key;
        } else {
          trailingToolsEnded = true;
        }
      }
    }
  }
  if (!calledTodoThisTurn || alreadyNudgedThisTurn || hasTrailingRepeatedTodo) return null;

  return {
    entries: [
      ...previousEntries,
      {
        type: "custom",
        customType: TODO_NUDGE_CUSTOM_TYPE,
        data: { version: 1, at: Date.now() },
      },
      {
        type: "custom_message",
        customType: TODO_NUDGE_CUSTOM_TYPE,
        display: false,
        content: `Note: The user-visible task checklist still shows ${activeCount} in_progress item(s) (${plan.completed}/${plan.items.length} completed). If that work is finished or obsolete, call ${TODO_WRITE_TOOL_NAME} now to mark items completed (or pass [] to clear) before settling. If the work truly cannot finish yet or requires user input, do not change it — simply keep your reply and stop.`,
      },
    ],
    continue: true,
  };
}

/** Keeps the live todo snapshot synced and guards against forgotten `in_progress` items on settle. */
export function createTodoExtension(prompt: SessionPromptPolicy): InlineExtension {
  return {
    name: "pi-desktop-todo",
    builtin: true,
    factory(pi) {
      pi.on("session_start", (_event, ctx) => {
        syncTodoPromptSection(prompt, ctx.sessionManager);
      });

      pi.on("before_agent_start", (_event, ctx) => {
        syncTodoPromptSection(prompt, ctx.sessionManager);
      });

      pi.on("turn_end", (_event, ctx) => {
        syncTodoPromptSection(prompt, ctx.sessionManager);
      });

      pi.on("agent_before_settle", (event, ctx) => {
        if (prompt.isForceEmpty()) return;
        if (event.outcome !== "completed" || event.continue) return;
        if (!pi.getActiveTools().includes(TODO_WRITE_TOOL_NAME)) return;
        const path = ctx.sessionManager.getBranch() as SessionEntry[];
        return (
          decideTodoBeforeSettle({
            path,
            goalState: readSessionGoalState(ctx.sessionManager),
            previousEntries: event.entries,
          }) ?? undefined
        );
      });
    },
  };
}
