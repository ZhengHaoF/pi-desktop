/**
 * `/goal` mode: the user states a goal once, and the agent keeps working —
 * across turns — until it reports every acceptance criterion as met with
 * evidence, or the continuation budget runs out. The user accepts, sends the
 * goal back with feedback, adds budget, or stops from the goal panel.
 *
 * The orchestration is a single inline extension: it registers the `/goal`
 * command and the `goal_report` tool, refreshes the prompt block, and uses the
 * `turn_end` boundary to continue the run. Boundaries need a model-visible
 * entry to continue, so each continuation appends a `custom_message` alongside
 * the counted `custom` entry.
 */
import {
  defineTool,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type InlineExtension,
  type SessionBoundaryDraft,
  type TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { GoalReportState, GoalState, Usage } from "../shared/types";
import type { ExtensionUiContextLike } from "../shared/pi-types";
import type { SessionPromptPolicy } from "./session-prompt-policy";
import {
  CHECKPOINT_EVERY,
  DEFAULT_MAX_CONTINUATIONS,
  MAX_BUDGET_MILLIONS,
  MAX_CONTINUATIONS,
  MIN_BUDGET_TOKENS,
  GOAL_CONTINUATION_TYPE,
  GOAL_CUSTOM_TYPE,
  GOAL_REPORT_TOOL_NAME,
  MAX_GOAL_CRITERIA,
  MAX_GOAL_CRITERION_LENGTH,
  MAX_GOAL_EVIDENCE_LENGTH,
  MAX_GOAL_LENGTH,
  readSessionGoalState,
  syncGoalPromptSection,
  type GoalEntry,
} from "./goal-state";

export const GOAL_COMMAND_NAME = "goal";

export interface GoalTurnDecision {
  entries: SessionBoundaryDraft[];
  continue: boolean;
}

function parseCriteria(text: string | undefined): string[] {
  if (!text) return [];
  return text
    .split(/[\r\n;]/)
    .map((line) => line.replace(/^[-*]\s*/, "").trim())
    .filter(Boolean)
    .slice(0, MAX_GOAL_CRITERIA)
    .map((line) => line.slice(0, MAX_GOAL_CRITERION_LENGTH));
}

export interface RunBudget {
  maxContinuations: number | null;
  budgetTokens: number | null;
}

export interface GoalCommandArgs {
  goal: string;
  criteria: string[];
  /** Explicit budget from `--turns` / `--tokens`; null means "ask in the dialog". */
  budget: RunBudget | null;
}

/** Applies the same bounds as the dialog; out-of-range input is rejected. */
export function validateRunBudget(candidate: RunBudget): RunBudget | null {
  const { maxContinuations, budgetTokens } = candidate;
  if (maxContinuations !== null && (maxContinuations < 1 || maxContinuations > MAX_CONTINUATIONS)) return null;
  if (budgetTokens !== null && (budgetTokens < MIN_BUDGET_TOKENS || budgetTokens > MAX_BUDGET_MILLIONS * 1_000_000))
    return null;
  if (maxContinuations === null && budgetTokens === null) return null;
  return { maxContinuations, budgetTokens };
}

const BUDGET_FLAG = /^--(turns|tokens)\s+(\S+)\s*/i;

/**
 * Splits `/goal` args into flags, the goal, and any explicitly supplied
 * criteria (`|` separates the goal from a `;`- or newline-separated list).
 */
export function parseGoalArgs(args: string): GoalCommandArgs {
  let rest = args.trim();
  let maxContinuations: number | null = null;
  let budgetTokens: number | null = null;
  for (let match = BUDGET_FLAG.exec(rest); match; match = BUDGET_FLAG.exec(rest)) {
    const value = Number(match[2]);
    if (!Number.isFinite(value)) break;
    if (match[1].toLowerCase() === "turns") maxContinuations = Math.round(value);
    else budgetTokens = Math.round(value * 1_000_000);
    rest = rest.slice(match[0].length);
  }
  const separator = rest.indexOf("|");
  const goal = (separator === -1 ? rest : rest.slice(0, separator)).trim();
  const criteria = separator === -1 ? [] : parseCriteria(rest.slice(separator + 1));
  const explicit = maxContinuations !== null || budgetTokens !== null;
  return { goal, criteria, budget: explicit ? validateRunBudget({ maxContinuations, budgetTokens }) : null };
}

const BUDGET_TEMPLATE = [`Turns: ${DEFAULT_MAX_CONTINUATIONS}`, "Token budget (M): "].join("\n");

/**
 * Reads the run-budget dialog. Returns null when the user gave neither cap or
 * typed something out of range; the caller then refuses to start the goal.
 */
export function parseRunBudget(text: string | undefined): RunBudget | null {
  if (!text) return null;
  let maxContinuations: number | null = null;
  let budgetTokens: number | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const value = (line.includes(":") ? line.slice(line.indexOf(":") + 1) : line).trim();
    if (!value) continue;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) continue;
    if (/turn|轮/i.test(line)) maxContinuations = Math.round(numeric);
    else if (/token|budget|预算/i.test(line)) budgetTokens = Math.round(numeric * 1_000_000);
  }
  if (maxContinuations !== null && (maxContinuations < 1 || maxContinuations > MAX_CONTINUATIONS)) return null;
  if (budgetTokens !== null && (budgetTokens < MIN_BUDGET_TOKENS || budgetTokens > MAX_BUDGET_MILLIONS * 1_000_000))
    return null;
  if (maxContinuations === null && budgetTokens === null) return null;
  return { maxContinuations, budgetTokens };
}

const BUDGET_DIALOG_TIMEOUT_MS = 5 * 60 * 1000;

async function askRunBudget(ctx: ExtensionCommandContext): Promise<RunBudget | null> {
  // Headless hosts keep a bounded default so automation cannot run unbounded.
  if (!ctx.hasUI) return { maxContinuations: DEFAULT_MAX_CONTINUATIONS, budgetTokens: null };
  const ui = ctx.ui as ExtensionUiContextLike;
  try {
    if (ui.goalSetup) {
      const picked = await ui.goalSetup(
        {
          defaultTurns: DEFAULT_MAX_CONTINUATIONS,
          maxTurns: MAX_CONTINUATIONS,
          maxBudgetMillions: MAX_BUDGET_MILLIONS,
        },
        { timeout: BUDGET_DIALOG_TIMEOUT_MS },
      );
      if (!picked) return null;
      return validateRunBudget({ maxContinuations: picked.turns, budgetTokens: picked.tokens });
    }
    // Older hosts and clients without the form fall back to the text template.
    const typed = await ui.editor("Run budget: set a turn cap or a token budget", BUDGET_TEMPLATE);
    return parseRunBudget(typed);
  } catch {
    return null;
  }
}

/**
 * Shown for a bare `/goal`. Flags are parsed only at the start of the args and
 * the `|` separator is the only way to supply criteria, so both forms have to
 * be visible here — the command list description cannot carry them.
 */
const GOAL_USAGE = [
  "Usage: /goal [--turns N] [--tokens M] <goal> [| <criterion>; <criterion>]",
  "Flags go first and skip the run-budget form; --tokens is in millions (0.5 = 500k).",
  "Criteria are optional — without them the model proposes its own.",
].join("\n");

function notifyGoal(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  message: string,
  type: "info" | "warning" | "error" = "warning",
): void {
  if (ctx.hasUI) ctx.ui.notify(message, type);
  else pi.sendMessage({ customType: "pi-desktop-goal-notice", content: message, display: true });
}

function goalStartMessage(goal: string, criteria: readonly string[]): string {
  return [
    "Goal mode is on. Work autonomously toward this goal until it is verified.",
    "",
    `Goal: ${goal}`,
    criteria.length
      ? ["Acceptance criteria:", ...criteria.map((criterion) => `- ${criterion}`)].join("\n")
      : "Acceptance criteria: none supplied — propose concrete, user-verifiable criteria in your first reply.",
    "",
    "First restate the goal and criteria, then write the plan with todo_write and begin working.",
  ].join("\n");
}

async function startGoal(
  pi: ExtensionAPI,
  prompt: SessionPromptPolicy,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const parsed = parseGoalArgs(args);
  const { goal, criteria } = parsed;
  if (!goal) {
    notifyGoal(pi, ctx, GOAL_USAGE, "info");
    return;
  }
  if (!ctx.isIdle()) {
    notifyGoal(pi, ctx, "Stop the current turn before starting a goal.");
    return;
  }
  const budget = parsed.budget ?? (await askRunBudget(ctx));
  if (!budget) {
    notifyGoal(pi, ctx, "Goal not started: set a turn cap or a token budget.");
    return;
  }
  pi.appendEntry(GOAL_CUSTOM_TYPE, {
    kind: "start",
    goal: goal.slice(0, MAX_GOAL_LENGTH),
    criteria,
    maxContinuations: budget.maxContinuations,
    budgetTokens: budget.budgetTokens,
    checkpointEvery: CHECKPOINT_EVERY,
  } satisfies GoalEntry);
  syncGoalPromptSection(prompt, ctx.sessionManager);
  // Extension commands own their LLM interaction; this starts the first turn.
  pi.sendUserMessage(goalStartMessage(goal, criteria));
}

/**
 * The decision for one completed turn. `null` settles the run: the goal is
 * waiting for the user, already decided, or not active.
 */
export function decideGoalTurnEnd(
  state: GoalState,
  previousEntries: readonly SessionBoundaryDraft[] = [],
  tokensThisTurn = 0,
): GoalTurnDecision | null {
  if (state.status !== "working") return null;
  const spent = state.tokensUsed + Math.max(0, Math.round(tokensThisTurn));
  const tokenHit = state.budgetTokens !== null && spent >= state.budgetTokens;
  const turnHit = state.maxContinuations !== null && state.continuations >= state.maxContinuations;
  if (tokenHit || turnHit) {
    return {
      entries: [
        ...previousEntries,
        {
          type: "custom",
          customType: GOAL_CUSTOM_TYPE,
          data: { kind: "budget_exhausted", reason: tokenHit ? "tokens" : "turns" } satisfies GoalEntry,
        },
        {
          type: "custom_message",
          customType: GOAL_CONTINUATION_TYPE,
          display: false,
          content: tokenHit
            ? "The goal's token budget is exhausted. Do not continue working. Summarize what is done, what remains, and which acceptance criteria are unmet, then stop and wait for the user."
            : "The goal's auto-continuation budget is exhausted. Do not continue working. Summarize what is done, what remains, and which acceptance criteria are unmet, then stop and wait for the user.",
        },
      ],
      continue: false,
    };
  }
  const next = state.continuations + 1;
  const checkpoint = state.checkpointEvery > 0 && next % state.checkpointEvery === 0;
  return {
    entries: [
      ...previousEntries,
      {
        type: "custom",
        customType: GOAL_CUSTOM_TYPE,
        data: {
          kind: "continue",
          ...(tokensThisTurn > 0 ? { tokens: Math.round(tokensThisTurn) } : {}),
        } satisfies GoalEntry,
      },
      {
        type: "custom_message",
        customType: GOAL_CONTINUATION_TYPE,
        display: false,
        content: checkpoint
          ? "Checkpoint: summarize progress against the acceptance criteria, update the todo_write plan for the remaining work, then continue."
          : "Continue working toward the goal. Keep todo_write current. If every acceptance criterion is met with verifiable evidence, call goal_report and stop; otherwise keep going.",
      },
    ],
    continue: true,
  };
}

/** Tokens one assistant turn actually consumed; 0 when the provider reported none. */
function turnTokens(message: unknown): number {
  const usage = (message as { usage?: Usage } | undefined)?.usage;
  if (!usage) return 0;
  return usage.totalTokens ?? usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function goalTurnEnd(
  prompt: SessionPromptPolicy,
  event: TurnEndEvent,
  sessionManager: Parameters<typeof readSessionGoalState>[0],
): GoalTurnDecision | undefined {
  syncGoalPromptSection(prompt, sessionManager);
  if (event.outcome !== "completed") return;
  const state = readSessionGoalState(sessionManager);
  if (!state) return;
  return decideGoalTurnEnd(state, event.entries, turnTokens(event.message)) ?? undefined;
}

function createGoalReportTool() {
  return defineTool({
    name: GOAL_REPORT_TOOL_NAME,
    label: "Goal report",
    description:
      "Report the status of the active goal's acceptance criteria with evidence. Call it only when every criterion is met with verifiable evidence, or when you are blocked and need a user decision. The user reviews the report in the goal panel and accepts the goal or sends it back with feedback.",
    promptSnippet: "Report goal acceptance criteria with evidence when the goal is verified",
    promptGuidelines: [
      "Call goal_report only in goal mode, when every criterion is met with verifiable evidence or you are blocked and need a user decision.",
      "Cite concrete evidence per criterion: test output, file paths, command results, screenshots. Never mark a criterion met without evidence.",
      "After goal_report, stop and wait for the user to accept the goal or send it back.",
    ],
    executionMode: "sequential",
    parameters: Type.Object({
      summary: Type.String({
        maxLength: MAX_GOAL_LENGTH,
        description: "One-paragraph summary of the outcome",
      }),
      criteria: Type.Array(
        Type.Object({
          criterion: Type.String({ maxLength: MAX_GOAL_CRITERION_LENGTH }),
          met: Type.Boolean({ description: "Whether this criterion is met, backed by the evidence below" }),
          evidence: Type.String({
            maxLength: MAX_GOAL_EVIDENCE_LENGTH,
            description: "Concrete evidence: test output, file paths, command results, screenshots",
          }),
        }),
        { minItems: 1, maxItems: MAX_GOAL_CRITERIA },
      ),
    }),
    async execute(_toolCallId, params) {
      const met = params.criteria.filter((criterion) => criterion.met).length;
      return {
        content: [
          {
            type: "text" as const,
            text: `Goal report recorded (${met}/${params.criteria.length} criteria met). Stop working and wait for the user's review.`,
          },
        ],
        details: {
          summary: params.summary,
          criteria: params.criteria,
        } satisfies GoalReportState,
      };
    },
  });
}

export function createGoalModeExtension(prompt: SessionPromptPolicy): InlineExtension {
  return {
    name: "pi-desktop-goal",
    builtin: true,
    factory(pi) {
      pi.registerCommand(GOAL_COMMAND_NAME, {
        description: "Work toward a goal with acceptance criteria until verified",
        handler: async (args, ctx) => startGoal(pi, prompt, args, ctx),
      });

      pi.registerTool(createGoalReportTool());

      pi.on("session_start", (_event, ctx) => {
        syncGoalPromptSection(prompt, ctx.sessionManager);
      });

      // Runs before the desktop prompt extension resolves the system prompt, so
      // each request sees the committed continuation count and goal status.
      pi.on("before_agent_start", (_event, ctx) => {
        syncGoalPromptSection(prompt, ctx.sessionManager);
      });

      pi.on("turn_end", (event, ctx) => goalTurnEnd(prompt, event, ctx.sessionManager));
    },
  };
}
