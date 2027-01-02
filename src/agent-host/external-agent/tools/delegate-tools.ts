/**
 * Delegation tools (Stage 3b): externally created sessions (`mode: "worker"`
 * with the full desktop tool set minus the reporting/delegation tools, or
 * `"raw"` with desktop defaults) and long-running delegated tasks with a
 * FIFO concurrency queue, wait/resume, and handoff parsing.
 *
 * Delegated sessions are normal sidebar-visible desktop sessions created
 * through the Host `agent.new` RPC; the prompt protocol (initial/follow-up
 * builders + `<handoff>` parsing) is reused from the in-process Worker
 * runner. Task completion is detected two ways, both converging on
 * `finalizeDelegateTask`: the `agent_settled`/`agent_end` event stream, and
 * the settled-poll path inside `*_wait`.
 */
import { randomUUID } from "node:crypto";
import {
  DEFAULT_SUBAGENT_PROFILE,
  SUBAGENT_PROFILES,
  getSubagentProfile,
  type SubagentProfile,
} from "../../../shared/multi-agent.ts";
import type { ExternalAgentTool } from "../mcp-server.ts";
import type { ExternalAgentRpcPort } from "../rpc-port.ts";
import type { ExternalAgentApprovals, PendingRequestInfo } from "../approvals.ts";
import {
  ExternalTaskRegistry,
  isTerminalExternalTaskStatus,
  type ExternalTask,
  type ExternalTaskDelegateContext,
} from "../tasks.ts";
import { validateExtensionUiResponseBody } from "./approval-tools.ts";
import {
  EXTERNAL_WORKER_EXCLUDED_TOOLS,
  EXTERNAL_WORKER_SYSTEM_RULES,
  isExternalSessionMode,
  resolveExternalSessionToolNames,
  type ExternalSessionMode,
} from "../session-mode.ts";
import {
  buildWorkerFollowUpPrompt,
  buildWorkerInitialPrompt,
  parseWorkerHandoff,
  stripWorkerHandoff,
  type WorkerFinalTurn,
  type WorkerTaskInput,
} from "../../worker-session-runner.ts";

export const EXTERNAL_DELEGATE_WAIT_DEFAULT_TIMEOUT_MS = 120_000;
export const EXTERNAL_DELEGATE_WAIT_MAX_TIMEOUT_MS = 600_000;
export const EXTERNAL_DELEGATE_WAIT_POLL_INTERVAL_MS = 1_500;

export interface DelegateToolDeps {
  rpc: ExternalAgentRpcPort;
  approvals: ExternalAgentApprovals;
  tasks?: ExternalTaskRegistry;
  /** Poll interval for `*_wait` loops (tests shrink it; production default 1500 ms). */
  waitPollIntervalMs?: number;
  now?: () => number;
}

/** Runtime context lives on the registry entry (see tasks.ts), not in this closure. */
type DelegateContext = ExternalTaskDelegateContext;

/** Last assistant text of a delegated session, plus how its newest message ended. */
interface FinalAssistantTurn {
  text: string;
  turn?: WorkerFinalTurn;
}

function profileOf(ctx: DelegateContext): SubagentProfile | undefined {
  return ctx.profileName ? (getSubagentProfile(ctx.profileName) as SubagentProfile | undefined) : undefined;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalStringList(args: Record<string, unknown>, key: string): string[] | undefined {
  const value = args[key];
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return list.length > 0 ? list : undefined;
}

function modeArg(args: Record<string, unknown>, fallback: ExternalSessionMode): ExternalSessionMode {
  const raw = args.mode;
  if (raw === undefined) return fallback;
  if (!isExternalSessionMode(raw)) throw new Error(`unsupported mode: ${String(raw)} (expected "worker" or "raw")`);
  return raw;
}

function profileArg(args: Record<string, unknown>): SubagentProfile {
  const raw = optionalString(args, "profile");
  if (!raw) return getSubagentProfile(DEFAULT_SUBAGENT_PROFILE) as SubagentProfile;
  const profile = getSubagentProfile(raw);
  if (!profile) {
    const available = SUBAGENT_PROFILES.map((item) => item.name).join(", ");
    throw new Error(`unknown profile: ${raw} (available: ${available})`);
  }
  return profile;
}

function deriveTitle(taskText: string): string {
  const firstLine = taskText.split(/\r?\n/u).find((line) => line.trim().length > 0) ?? "Delegated task";
  const trimmed = firstLine.trim();
  return trimmed.length > 60 ? `${trimmed.slice(0, 57)}…` : trimmed;
}

/**
 * The prompt builders only read title/task/constraints/acceptanceCriteria,
 * so a partial cast keeps the delegation prompt text identical to the
 * in-process Worker protocol without fabricating a full WorkerTaskInput.
 */
function workerPromptInput(ctx: DelegateContext, taskText?: string): WorkerTaskInput {
  return {
    title: ctx.title,
    task: taskText ?? ctx.task,
    ...(ctx.constraints !== undefined ? { constraints: ctx.constraints } : {}),
    ...(ctx.acceptanceCriteria !== undefined ? { acceptanceCriteria: ctx.acceptanceCriteria } : {}),
  } as unknown as WorkerTaskInput;
}

function withWorkerRules(prompt: string): string {
  return `${prompt}\n\n${EXTERNAL_WORKER_SYSTEM_RULES}`;
}

/** Extract plain text from an assistant message's content (string or blocks). */
function assistantMessageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (block): block is { type: string; text: string } =>
        !!block && typeof block === "object" && (block as { type?: unknown }).type === "text",
    )
    .map((block) => String(block.text ?? ""))
    .join("")
    .trim();
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface DelegateToolsResult {
  tools: ExternalAgentTool[];
  dispose: () => void;
}

export function createDelegateTools(deps: DelegateToolDeps): DelegateToolsResult {
  const { rpc, approvals } = deps;
  const tasks = deps.tasks ?? new ExternalTaskRegistry();
  const pollIntervalMs = Math.max(1, Math.floor(deps.waitPollIntervalMs ?? EXTERNAL_DELEGATE_WAIT_POLL_INTERVAL_MS));
  const now = deps.now ?? (() => Date.now());
  let disposed = false;

  async function defaultCwd(signal?: AbortSignal): Promise<string> {
    const result = (await rpc.call("system.defaultCwd", {}, signal ? { signal } : {})) as {
      cwd?: unknown;
    } | null;
    if (result && typeof result.cwd === "string" && result.cwd.length > 0) return result.cwd;
    throw new Error("cwd is required");
  }

  async function resolveCwd(ctx: DelegateContext | undefined, signal?: AbortSignal): Promise<string> {
    if (ctx?.cwd) return ctx.cwd;
    return defaultCwd(signal);
  }

  function extractSessionId(result: unknown): string {
    const sessionId = (result as { sessionId?: unknown } | null)?.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new Error("agent.new did not return a sessionId");
    }
    return sessionId;
  }

  async function renameExternalSession(sessionId: string, title: string | undefined): Promise<void> {
    if (!title) return;
    try {
      await rpc.call("sessions.rename", { id: sessionId, name: `[agent] ${title}` });
    } catch {
      /* naming is cosmetic; the auto-generated title remains as fallback */
    }
  }

  function buildAgentNewParams(input: {
    cwd: string;
    projectId?: string;
    provider?: string;
    modelId?: string;
    thinkingLevel?: string;
    toolNames?: string[];
    message?: string;
  }): Record<string, unknown> {
    const params: Record<string, unknown> = { cwd: input.cwd };
    if (input.projectId !== undefined) params.projectId = input.projectId;
    if (input.provider !== undefined || input.modelId !== undefined) {
      if (!input.provider || !input.modelId) throw new Error("provider and modelId must be provided together");
      params.provider = input.provider;
      params.modelId = input.modelId;
      // Explicit pin: bypasses the Auto virtual model / channel-default
      // selection so worker routing stays off for this session.
      params.modelSelectionExplicit = true;
    }
    if (input.thinkingLevel !== undefined) params.thinkingLevel = input.thinkingLevel;
    if (input.toolNames !== undefined) params.toolNames = input.toolNames;
    if (input.message !== undefined) params.message = input.message;
    return params;
  }

  function resolveToolNames(ctx: DelegateContext): string[] | undefined {
    if (ctx.mode === "raw") return undefined;
    const resolved = resolveExternalSessionToolNames("worker", process.platform) ?? [];
    const profileTools = profileOf(ctx)?.tools ?? [];
    if (profileTools.length === 0) return resolved;
    const excluded = new Set(EXTERNAL_WORKER_EXCLUDED_TOOLS);
    const names = new Set<string>();
    for (const name of profileTools) if (!excluded.has(name)) names.add(name);
    // ask_question stays available on every profile; the reporting and
    // delegation tools stay excluded even when a profile lists them.
    if (!names.has("ask_question")) names.add("ask_question");
    return [...names];
  }

  /**
   * Cheapest allowed read of the last assistant text: a small
   * `sessions.context` window (`get_last_assistant_text` is not in the
   * external plane's agent.command allowlist).
   *
   * `text` keeps its historical meaning (the newest non-empty assistant text) so
   * wait output does not change; `turn` describes the *newest* assistant message,
   * which is what decides whether the run actually finished its report.
   */
  async function fetchFinalAssistantTurn(sessionId: string, signal?: AbortSignal): Promise<FinalAssistantTurn> {
    const result = (await rpc.call(
      "sessions.context",
      { id: sessionId, historyWindow: { maxTurns: 2, maxBytes: 65_536 } },
      signal ? { signal } : {},
    )) as { context?: { messages?: unknown }; messages?: unknown } | null;
    const messages = Array.isArray(result?.context?.messages)
      ? result.context.messages
      : Array.isArray(result?.messages)
        ? result.messages
        : [];
    let text = "";
    let turn: WorkerFinalTurn | undefined;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i] as { role?: unknown; stopReason?: unknown; errorMessage?: unknown };
      if (message?.role !== "assistant") continue;
      const messageText = assistantMessageText(message);
      // Only the newest assistant message describes how the run ended: an earlier
      // attempt pi retried after a provider error must not mask a clean final one.
      if (!turn) {
        turn = {
          ...(typeof message.stopReason === "string" ? { stopReason: message.stopReason } : {}),
          ...(typeof message.errorMessage === "string" ? { errorMessage: message.errorMessage } : {}),
          hasText: messageText.length > 0,
        };
      }
      if (messageText) {
        text = messageText;
        break;
      }
    }
    return { text, ...(turn ? { turn } : {}) };
  }

  /** Terminal transition for a delegate task from its last assistant text and turn outcome. */
  function finalizeDelegateTask(taskId: string, lastText: string, turn?: WorkerFinalTurn): ExternalTask {
    const handoff = parseWorkerHandoff(lastText, turn);
    const status = handoff.status === "done" ? "done" : handoff.status === "needs_input" ? "needs_input" : "failed";
    return tasks.update(taskId, { status, lastHandoff: handoff });
  }

  async function finalizeFromSession(sessionId: string): Promise<void> {
    const task = tasks.getBySessionId(sessionId);
    if (!task || task.kind !== "delegate") return;
    if (task.status !== "running" && task.status !== "waiting_user") return;
    const runtime = tasks.getDelegateContext(task.taskId);
    if (runtime?.finalizing) return;
    if (runtime) runtime.finalizing = true;
    try {
      const snapshot = await fetchFinalAssistantTurn(sessionId).catch((): FinalAssistantTurn => ({ text: "" }));
      const current = tasks.get(task.taskId);
      if (current && (current.status === "running" || current.status === "waiting_user")) {
        finalizeDelegateTask(task.taskId, snapshot.text, snapshot.turn);
      }
    } finally {
      const rt = tasks.getDelegateContext(task.taskId);
      if (rt) rt.finalizing = false;
    }
  }

  // Event-driven finalization frees the concurrency slot as soon as a turn
  // settles, even when nobody is actively waiting on the task.
  let unsubscribeEvents: (() => void) | undefined;
  if (typeof rpc.onEvents === "function") {
    unsubscribeEvents = rpc.onEvents((event) => {
      if (event.topic !== "agent.events" || !event.data || typeof event.data !== "object") return;
      const type = (event.data as { type?: unknown }).type;
      if (type !== "agent_settled" && type !== "agent_end") return;
      void finalizeFromSession(event.key);
    });
  }

  /** `onStart` handler: create the session, or send a queued resume prompt. */
  async function startTask(task: ExternalTask): Promise<void> {
    const ctx = tasks.getDelegateContext(task.taskId);
    if (!ctx) throw new Error(`missing delegate context for task ${task.taskId}`);
    if (ctx.pendingPrompt !== undefined) {
      const sessionId = task.sessionId;
      if (!sessionId) throw new Error(`queued resume for task ${task.taskId} has no session`);
      const prompt = ctx.pendingPrompt;
      ctx.pendingPrompt = undefined;
      await rpc.call("agent.command", { sessionId, command: { type: "prompt", message: prompt } });
      return;
    }
    const cwd = await resolveCwd(ctx);
    const guidance = profileOf(ctx)?.guidance ? `\n\n${profileOf(ctx)?.guidance}` : "";
    const message = `${withWorkerRules(buildWorkerInitialPrompt(workerPromptInput(ctx)))}${guidance}`;
    const result = await rpc.call(
      "agent.new",
      buildAgentNewParams({
        cwd,
        projectId: ctx.projectId,
        provider: ctx.provider,
        modelId: ctx.modelId,
        thinkingLevel: ctx.thinkingLevel,
        toolNames: resolveToolNames(ctx),
        message,
      }),
    );
    const sessionId = extractSessionId(result);
    const current = tasks.get(task.taskId);
    if (current && current.status === "running") {
      tasks.update(task.taskId, { sessionId });
    }
    approvals.recheck(sessionId);
    await renameExternalSession(sessionId, ctx.title);
  }
  tasks.setStartHandler(startTask);

  interface WaitTarget {
    task?: ExternalTask;
    sessionId?: string;
  }

  function resolveWaitTarget(args: Record<string, unknown>): WaitTarget {
    const taskId = optionalString(args, "taskId");
    const sessionId = optionalString(args, "sessionId");
    if (!taskId && !sessionId) throw new Error("taskId or sessionId is required");
    if (taskId) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`unknown task: ${taskId}`);
      return { task, sessionId: sessionId ?? task.sessionId };
    }
    return { task: tasks.getBySessionId(sessionId as string), sessionId };
  }

  function clampTimeoutMs(raw: unknown): number {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return EXTERNAL_DELEGATE_WAIT_DEFAULT_TIMEOUT_MS;
    return Math.min(EXTERNAL_DELEGATE_WAIT_MAX_TIMEOUT_MS, Math.max(0, Math.floor(raw)));
  }

  function waitResult(input: {
    sessionId: string | undefined;
    task: ExternalTask | undefined;
    status: string;
    running: boolean;
    pending?: PendingRequestInfo;
    lastAssistantText?: string;
    elapsedMs: number;
  }): Record<string, unknown> {
    const result: Record<string, unknown> = {
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.task ? { taskId: input.task.taskId } : {}),
      status: input.status,
      running: input.running,
      elapsedMs: input.elapsedMs,
    };
    if (input.pending !== undefined) result.pending = input.pending;
    const handoff =
      input.pending === undefined && isTerminalExternalTaskStatus(input.status as ExternalTask["status"])
        ? input.task?.lastHandoff
        : undefined;
    if (handoff) {
      result.summary = handoff.summary;
      result.evidence = handoff.evidence;
      result.changedFiles = handoff.changedFiles;
      result.verification = handoff.verification;
      if (handoff.question !== undefined) result.question = handoff.question;
    }
    const cleanedText = input.lastAssistantText !== undefined ? stripWorkerHandoff(input.lastAssistantText) : "";
    const duplicatesHandoff =
      handoff !== undefined && (cleanedText === handoff.summary || cleanedText === handoff.evidence);
    if (cleanedText.length > 0 && !duplicatesHandoff) {
      result.lastAssistantText = cleanedText;
    }
    return result;
  }

  async function waitForSettled(
    args: Record<string, unknown>,
    ctx: {
      signal: AbortSignal;
      reportProgress: (info: { progress: number; total?: number; message?: string }) => void;
    },
  ): Promise<Record<string, unknown>> {
    const timeoutMs = clampTimeoutMs(args.timeoutMs);
    const startedAt = now();
    const deadline = startedAt + timeoutMs;
    let idlePolls = 0;
    let lastText = "";
    let lastTurn: WorkerFinalTurn | undefined;
    let lastRunning = false;

    for (;;) {
      const elapsedMs = Math.max(0, now() - startedAt);
      const target = resolveWaitTarget(args);
      let task = target.task ? tasks.get(target.task.taskId) : undefined;
      const sessionId = task?.sessionId ?? target.sessionId;

      let pendingAsk: PendingRequestInfo | undefined;
      let running = false;
      if (sessionId !== undefined) {
        const state = (await rpc
          .call("agent.state", { sessionId }, { signal: ctx.signal })
          .catch(() => ({ running: false }))) as { running?: unknown } | null;
        running = state?.running === true;
        lastRunning = running;
        pendingAsk = approvals.pending(sessionId).find((entry) => entry.method === "ask");
        const snapshot = await fetchFinalAssistantTurn(sessionId, ctx.signal).catch(() => undefined);
        if (snapshot) {
          lastText = snapshot.text;
          lastTurn = snapshot.turn;
        }
      }
      task = task ? tasks.get(task.taskId) : undefined;
      const statusNow = task?.status ?? (running ? "running" : "done");
      ctx.reportProgress({
        progress: elapsedMs,
        total: timeoutMs,
        message: `waiting: status=${pendingAsk ? "needs_input" : statusNow}`,
      });

      if (ctx.signal.aborted) {
        return waitResult({
          sessionId,
          task,
          status: pendingAsk ? "needs_input" : statusNow,
          running,
          ...(pendingAsk ? { pending: pendingAsk } : {}),
          lastAssistantText: lastText,
          elapsedMs: Math.max(0, now() - startedAt),
        });
      }

      if (task && isTerminalExternalTaskStatus(task.status)) {
        return waitResult({
          sessionId,
          task,
          status: task.status,
          running: false,
          lastAssistantText: lastText,
          elapsedMs: Math.max(0, now() - startedAt),
        });
      }

      if (pendingAsk) {
        if (task && task.kind === "delegate" && task.status === "running") {
          tasks.updateDelegateContext(task.taskId, { pendingAskRequestId: pendingAsk.requestId });
          tasks.update(task.taskId, { status: "waiting_user" });
          task = tasks.get(task.taskId);
        }
        return waitResult({
          sessionId,
          task,
          status: "needs_input",
          running,
          pending: pendingAsk,
          lastAssistantText: lastText,
          elapsedMs: Math.max(0, now() - startedAt),
        });
      }

      if (task && task.kind === "delegate" && task.status === "waiting_user" && running) {
        tasks.updateDelegateContext(task.taskId, { pendingAskRequestId: undefined });
        tasks.update(task.taskId, { status: "running" });
        task = tasks.get(task.taskId);
      }

      if (sessionId !== undefined && !running) idlePolls += 1;
      else idlePolls = 0;

      if (sessionId !== undefined && idlePolls >= 2) {
        if (task && task.kind === "delegate") {
          const done = finalizeDelegateTask(task.taskId, lastText, lastTurn);
          return waitResult({
            sessionId,
            task: done,
            status: done.status,
            running: false,
            lastAssistantText: lastText,
            elapsedMs: Math.max(0, now() - startedAt),
          });
        }
        if (task && task.kind === "session" && task.status === "running") {
          const done = tasks.update(task.taskId, { status: "done" });
          return waitResult({
            sessionId,
            task: done,
            status: "done",
            running: false,
            lastAssistantText: lastText,
            elapsedMs: Math.max(0, now() - startedAt),
          });
        }
        if (!task) {
          return waitResult({
            sessionId,
            task: undefined,
            status: "done",
            running: false,
            lastAssistantText: lastText,
            elapsedMs: Math.max(0, now() - startedAt),
          });
        }
      }

      if (now() >= deadline) {
        return waitResult({
          sessionId,
          task,
          status: task ? task.status : running ? "running" : "done",
          running: task ? task.status === "running" || task.status === "waiting_user" : lastRunning,
          lastAssistantText: lastText,
          elapsedMs: Math.max(0, now() - startedAt),
        });
      }

      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now())), ctx.signal);
    }
  }

  function findTaskForResume(args: Record<string, unknown>): ExternalTask {
    const taskId = optionalString(args, "taskId");
    const sessionId = optionalString(args, "sessionId");
    if (taskId) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`unknown task: ${taskId}`);
      return task;
    }
    if (sessionId) {
      const task = tasks.getBySessionId(sessionId);
      if (!task) throw new Error(`unknown task for session: ${sessionId}`);
      return task;
    }
    throw new Error("taskId is required");
  }

  const sessionCreateTool: ExternalAgentTool = {
    name: "pi_session_create",
    description:
      "Create a Pi Desktop session through the external-agent plane. mode 'worker' (default) pins the full tool set minus goal_report/ai_feedback/delegate_task and keeps ask_question; mode 'raw' applies desktop defaults. Optional provider+modelId pin that model explicitly.",
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: { type: "string" },
        projectId: { type: "string" },
        provider: { type: "string" },
        modelId: { type: "string" },
        thinkingLevel: { type: "string" },
        mode: { type: "string", enum: ["worker", "raw"] },
        title: { type: "string" },
        message: { type: "string", description: "Optional initial prompt sent to the new session" },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const mode = modeArg(args, "worker");
      const cwd = optionalString(args, "cwd") ?? (await defaultCwd(ctx.signal));
      const title = optionalString(args, "title");
      const message = optionalString(args, "message");
      const delegateCtx: DelegateContext = {
        title: title ?? cwd,
        task: message ?? "",
        mode,
      };
      const result = await rpc.call(
        "agent.new",
        buildAgentNewParams({
          cwd,
          projectId: optionalString(args, "projectId"),
          provider: optionalString(args, "provider"),
          modelId: optionalString(args, "modelId"),
          thinkingLevel: optionalString(args, "thinkingLevel"),
          toolNames: resolveToolNames(delegateCtx),
          message: message ? (mode === "worker" ? withWorkerRules(message) : message) : undefined,
        }),
        { signal: ctx.signal },
      );
      const sessionId = extractSessionId(result);
      // Always registered as running: pi_wait settles it to done after two
      // idle polls, which is also correct for a just-created idle session.
      const task = tasks.registerSession({
        sessionId,
        mode,
        title,
        status: "running",
        startedAt: now(),
      });
      approvals.recheck(sessionId);
      await renameExternalSession(sessionId, title);
      return { sessionId, taskId: task.taskId, mode, status: task.status };
    },
  };

  const delegateStartTool: ExternalAgentTool = {
    name: "pi_delegate_start",
    description:
      "Start a delegated task in a new worker-mode desktop session. Returns immediately with taskId (status queued when EXTERNAL_AGENT_MAX_CONCURRENT_TASKS delegate tasks are already running, FIFO). Poll with pi_delegate_wait.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        task: { type: "string", description: "Task instructions (aliases: prompt, instructions)" },
        prompt: { type: "string" },
        instructions: { type: "string" },
        cwd: { type: "string" },
        projectId: { type: "string" },
        provider: { type: "string" },
        modelId: { type: "string" },
        thinkingLevel: { type: "string" },
        mode: { type: "string", enum: ["worker", "raw"] },
        profile: { type: "string", description: "Subagent profile: explorer | tester | reviewer | worker" },
        constraints: { type: "string" },
        acceptanceCriteria: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const taskText =
        optionalString(args, "task") ?? optionalString(args, "prompt") ?? optionalString(args, "instructions");
      if (!taskText) throw new Error("task is required");
      const mode = modeArg(args, "worker");
      const profile = profileArg(args);
      const title = optionalString(args, "title") ?? deriveTitle(taskText);
      const delegateCtx: DelegateContext = {
        title,
        task: taskText,
        constraints: optionalString(args, "constraints"),
        acceptanceCriteria: optionalStringList(args, "acceptanceCriteria"),
        cwd: optionalString(args, "cwd"),
        projectId: optionalString(args, "projectId"),
        provider: optionalString(args, "provider"),
        modelId: optionalString(args, "modelId"),
        thinkingLevel: optionalString(args, "thinkingLevel"),
        mode,
        profileName: profile.name,
      };
      // Context rides on the registry entry: enqueue pumps synchronously
      // (onStart reads it by taskId) and it survives tools-factory restarts.
      const taskId = randomUUID();
      const task = tasks.enqueue({
        kind: "delegate",
        mode,
        profile: profile.name,
        title,
        taskId,
        delegateContext: delegateCtx,
      });
      return {
        taskId: task.taskId,
        status: tasks.get(task.taskId)?.status ?? task.status,
        mode,
        profile: profile.name,
        title,
      };
    },
  };

  const delegateWaitTool: ExternalAgentTool = {
    name: "pi_delegate_wait",
    description:
      "Wait for a delegated task (by taskId or sessionId) to settle, hit a pending ask_question (status needs_input), or time out. Returns handoff fields on completion. Default timeout 120s, max 600s; progress is reported per poll.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        sessionId: { type: "string" },
        timeoutMs: { type: "number" },
      },
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      if (!optionalString(args, "taskId") && !optionalString(args, "sessionId")) {
        throw new Error("taskId or sessionId is required");
      }
      return waitForSettled(args, ctx);
    },
  };

  const waitTool: ExternalAgentTool = {
    name: "pi_wait",
    description:
      "Generic wait: poll any sessionId/taskId until settled (two consecutive not-running polls, no pending ask), a pending ask appears (status needs_input), or timeout. Returns {sessionId, taskId?, status, running, pending?, lastAssistantText?, elapsedMs}.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        sessionId: { type: "string" },
        timeoutMs: { type: "number" },
      },
      additionalProperties: false,
    },
    handler: (args, ctx) => {
      if (!optionalString(args, "taskId") && !optionalString(args, "sessionId")) {
        throw new Error("taskId or sessionId is required");
      }
      return waitForSettled(args, ctx);
    },
  };

  const delegateResumeTool: ExternalAgentTool = {
    name: "pi_delegate_resume",
    description:
      "Resume a settled delegate task in its existing session: {answer} continues a needs_input task, and resolves a waiting_user task's pending ask (string = free text, or [{question,selected,other?}]); {instructions, rework:true} is a rework round (tracked via rounds with no hard cap); plain {instructions} after an interrupted task resumes it without counting a round.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        sessionId: { type: "string" },
        answer: {
          description: "Free-text answer, or array of {question, selected, other?} answers for a pending ask",
          anyOf: [{ type: "string" }, { type: "array" }],
        },
        instructions: { type: "string" },
        rework: { type: "boolean" },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const task = findTaskForResume(args);
      if (task.kind !== "delegate") throw new Error(`task ${task.taskId} is not a delegate task`);
      if (!task.sessionId) throw new Error(`task ${task.taskId} has no session yet (status=${task.status})`);
      const answerText = optionalString(args, "answer");
      const answerArray = Array.isArray(args.answer) ? args.answer : undefined;
      const hasAnswer = answerText !== undefined || (answerArray !== undefined && answerArray.length > 0);
      if (task.status === "waiting_user" && hasAnswer) {
        const sessionId = task.sessionId;
        const runtime = tasks.getDelegateContext(task.taskId);
        const pendingList = approvals.pending(sessionId).filter((entry) => entry.method === "ask");
        const pending = pendingList.find((entry) => entry.requestId === runtime?.pendingAskRequestId) ?? pendingList[0];
        if (pending) {
          let response: Record<string, unknown>;
          if (answerArray) {
            response = validateExtensionUiResponseBody({ answers: answerArray });
          } else {
            const questions = pending.questions;
            const first = Array.isArray(questions) ? (questions[0] as { question?: unknown } | undefined) : undefined;
            const question = typeof first?.question === "string" ? first.question : "question";
            response = { answers: [{ question, other: answerText }] };
          }
          await approvals.respond(pending.requestId, response, sessionId);
          tasks.updateDelegateContext(task.taskId, { pendingAskRequestId: undefined });
          tasks.update(task.taskId, { status: "running" });
          return { taskId: task.taskId, sessionId, status: "running", responded: pending.requestId };
        }
        // No pending ask: fall through to the handoff prompt path below.
      }
      if (task.status === "running" || (task.status === "waiting_user" && !hasAnswer)) {
        throw new Error(`task ${task.taskId} is still running; wait for it to settle before resuming`);
      }
      if (task.status === "queued") throw new Error(`task ${task.taskId} is queued; wait for it to start first`);
      const answer = answerText;
      const instructions = optionalString(args, "instructions");
      const ctxSide: DelegateContext = tasks.getDelegateContext(task.taskId) ?? {
        title: task.title ?? "Delegated task",
        task: "",
        mode: task.mode,
      };
      if (!tasks.getDelegateContext(task.taskId)) tasks.setDelegateContext(task.taskId, ctxSide);
      let resumeMode: "needs_input" | "interrupted" | "rework";
      let text: string;
      let rounds = task.rounds;
      if (answer) {
        resumeMode = "needs_input";
        text = answer;
      } else if (answerArray && answerArray.length > 0) {
        resumeMode = "needs_input";
        const first = answerArray[0] as { other?: unknown; selected?: unknown };
        text = typeof first?.other === "string" ? first.other : "answered";
      } else if (instructions && args.rework === true) {
        resumeMode = "rework";
        text = instructions;
        rounds = task.rounds + 1;
      } else if (instructions && task.status === "interrupted") {
        resumeMode = "interrupted";
        text = instructions;
      } else if (instructions && task.status === "needs_input") {
        resumeMode = "needs_input";
        text = instructions;
      } else if (instructions) {
        // done/failed without rework:true counts as a rework round.
        resumeMode = "rework";
        text = instructions;
        rounds = task.rounds + 1;
      } else {
        throw new Error("answer or instructions is required");
      }
      const prompt = withWorkerRules(buildWorkerFollowUpPrompt(workerPromptInput(ctxSide, text), resumeMode));
      const sessionId = task.sessionId;
      if (tasks.runningCount() >= tasks.maxRunning) {
        ctxSide.pendingPrompt = prompt;
        tasks.setDelegateContext(task.taskId, ctxSide);
        const updated = tasks.update(task.taskId, { status: "queued", rounds, endedAt: undefined });
        return { taskId: task.taskId, sessionId, status: updated.status, rounds: updated.rounds };
      }
      await rpc.call(
        "agent.command",
        { sessionId, command: { type: "prompt", message: prompt } },
        { signal: ctx.signal },
      );
      const updated = tasks.update(task.taskId, { status: "running", rounds, endedAt: undefined });
      return { taskId: task.taskId, sessionId, status: updated.status, rounds: updated.rounds };
    },
  };

  const delegateAbortTool: ExternalAgentTool = {
    name: "pi_delegate_abort",
    description: "Abort a delegate task's current turn and mark it interrupted (resumable via pi_delegate_resume).",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        sessionId: { type: "string" },
      },
      additionalProperties: false,
    },
    handler: async (args) => {
      const taskId = optionalString(args, "taskId");
      const sessionIdArg = optionalString(args, "sessionId");
      if (!taskId && !sessionIdArg) throw new Error("taskId or sessionId is required");
      const task = taskId ? tasks.get(taskId) : sessionIdArg ? tasks.getBySessionId(sessionIdArg) : undefined;
      if (taskId && !task) throw new Error(`unknown task: ${taskId}`);
      const sessionId = task?.sessionId ?? sessionIdArg;
      if (sessionId) {
        try {
          await rpc.call("agent.command", { sessionId, command: { type: "abort" } });
        } catch {
          /* mark interrupted regardless; the turn may already have ended */
        }
      }
      if (task) {
        const ctxSide = tasks.getDelegateContext(task.taskId);
        if (ctxSide) ctxSide.pendingPrompt = undefined;
        const updated = tasks.update(task.taskId, { status: "interrupted" });
        return { taskId: updated.taskId, sessionId, status: updated.status };
      }
      return { sessionId, status: "interrupted" };
    },
  };

  const delegateListTool: ExternalAgentTool = {
    name: "pi_delegate_list",
    description: "List external delegate/session tasks tracked by the plane, optionally filtered by status.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["queued", "running", "waiting_user", "done", "needs_input", "failed", "interrupted"],
        },
      },
      additionalProperties: false,
    },
    handler: (args) => {
      const status = optionalString(args, "status");
      if (
        status !== undefined &&
        !["queued", "running", "waiting_user", "done", "needs_input", "failed", "interrupted"].includes(status)
      ) {
        throw new Error(`unsupported status: ${status}`);
      }
      return {
        tasks: tasks.list(status as ExternalTask["status"] | undefined),
        running: tasks.runningCount(),
        maxConcurrent: tasks.maxRunning,
      };
    },
  };

  const tools: ExternalAgentTool[] = [
    sessionCreateTool,
    delegateStartTool,
    delegateWaitTool,
    delegateResumeTool,
    delegateAbortTool,
    delegateListTool,
    waitTool,
  ];
  return {
    tools,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      try {
        unsubscribeEvents?.();
      } catch {
        /* best-effort unsubscribe */
      }
      unsubscribeEvents = undefined;
      if (tasks.onStart === startTask) tasks.setStartHandler(undefined);
      for (const task of tasks.list("queued")) {
        const runtime = tasks.getDelegateContext(task.taskId);
        if (runtime) runtime.finalizing = false;
      }
    },
  };
}
