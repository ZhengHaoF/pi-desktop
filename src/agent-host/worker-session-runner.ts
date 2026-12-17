import {
  createAgentSessionFromServices,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import type { ModelReference, MultiAgentConfig } from "../contract/model-settings";
import { AI_FEEDBACK_TOOL_NAME } from "../shared/ai-feedback";
import {
  DELEGATE_TASK_TOOL_NAME,
  type DelegationOutcomeStatus,
  type DelegationReport,
  type DelegationStep,
} from "../shared/multi-agent";
import { excludedPiTools } from "../shared/pi-tool-policy";
import type { AgentSessionLike } from "../shared/pi-types";
import type { Usage as PiAiUsage } from "@earendil-works/pi-ai";
import type { Usage } from "../shared/types";
import { createDesktopAgentSessionServices } from "./desktop-session-services";
import { createDesktopSessionTools } from "./desktop-session-tools";
import { retiredRadiusSelection } from "./radius-retirement";
import { disposeSdkSession } from "./session-dispose";
import { SessionExecutionHistory } from "./session-execution-history";
import { getAgentSessionSource, setAgentSessionSource } from "./session-source";
import { SessionToolPolicy } from "./session-tool-policy";
import type { ToolchainRuntime } from "./toolchain-runtime";

const EXCLUDED_WORKER_TOOLS = new Set([DELEGATE_TASK_TOOL_NAME, "ask_question", "goal_report", AI_FEEDBACK_TOOL_NAME]);
const MAX_REPORT_STEPS = 40;
const HANDOFF_TAG_RE = /<handoff>\s*([\s\S]*?)\s*<\/handoff>/iu;

export interface WorkerSessionHandle {
  prompt: (text: string) => Promise<void>;
  abort: () => Promise<void>;
  subscribe: (listener: (event: WorkerAgentEvent) => void) => () => void;
  getLastAssistantText: () => string;
  dispose: () => Promise<void>;
}

export type WorkerAgentEvent =
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args?: unknown }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; partialResult?: unknown }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; isError?: boolean }
  | {
      type: "message_end";
      message?: {
        role?: string;
        provider?: string;
        model?: string;
        usage?: Usage;
        content?: unknown;
      };
    };

export interface WorkerTaskInput {
  parentSessionId: string;
  parentSessionManager: SessionManager;
  cwd: string;
  agentDir?: string;
  modelRegistry: ModelRegistry;
  config: MultiAgentConfig;
  parentActiveTools: string[];
  parentProjectTrusted: boolean;
  title: string;
  task: string;
  constraints?: string;
  acceptanceCriteria?: string[];
  workerId?: string;
  signal?: AbortSignal;
  onUpdate?: (report: DelegationReport) => void;
  onUsage?: (provider: string, model: string, usage: PiAiUsage, note: string) => void;
}

interface WorkerRecord {
  workerId: string;
  modelKey: string;
  handle: WorkerSessionHandle;
  reworkCount: number;
  turnCount: number;
  lastStatus: DelegationOutcomeStatus;
  totalTokens: number;
}

export type WorkerFactory = (params: {
  cwd: string;
  agentDir: string;
  modelRegistry: ModelRegistry;
  workerRef: ModelReference;
  allowedTools: string[];
  parentSource: "local" | "channel";
  parentProjectTrusted: boolean;
}) => Promise<WorkerSessionHandle>;

function truncateText(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return toolName;
  const record = args as Record<string, unknown>;
  const pathVal = record.path ?? record.file_path ?? record.target ?? record.directory;
  if (typeof pathVal === "string" && pathVal.trim()) return `${toolName} ${pathVal.trim()}`;
  const command = record.command;
  if (typeof command === "string" && command.trim()) {
    return truncateText(command.trim(), 72);
  }
  const pattern = record.pattern ?? record.query;
  if (typeof pattern === "string" && pattern.trim()) return `${toolName} "${pattern.trim()}"`;
  return toolName;
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      block && typeof block === "object" && (block as { type?: unknown }).type === "text"
        ? [String((block as { text?: unknown }).text ?? "")]
        : [],
    )
    .join("\n")
    .trim();
}

export function parseWorkerHandoff(rawText: string): {
  status: DelegationOutcomeStatus;
  summary: string;
  changedFiles: string[];
  verification: string;
  question?: string;
} {
  const match = HANDOFF_TAG_RE.exec(rawText);
  if (match?.[1]) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>;
      const status: DelegationOutcomeStatus =
        parsed.status === "needs_input" || parsed.status === "failed" ? parsed.status : "done";
      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : rawText.replace(HANDOFF_TAG_RE, "").trim() || "Worker finished.";
      const changedFiles = Array.isArray(parsed.changedFiles)
        ? parsed.changedFiles.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : [];
      const verification = typeof parsed.verification === "string" ? parsed.verification.trim() : "";
      const question =
        typeof parsed.question === "string" && parsed.question.trim() ? parsed.question.trim() : undefined;
      return { status, summary, changedFiles, verification, ...(question ? { question } : {}) };
    } catch {
      // Fall back to plain prose if JSON inside <handoff> was malformed.
    }
  }
  const cleaned = rawText.replace(HANDOFF_TAG_RE, "").trim();
  return {
    status: "done",
    summary: cleaned || "Worker finished without summary.",
    changedFiles: [],
    verification: "",
  };
}

function buildWorkerInitialPrompt(input: WorkerTaskInput): string {
  const sections = [`Task Title: ${input.title}`, `Task Instructions:\n${input.task}`];
  if (input.constraints?.trim()) sections.push(`Constraints:\n${input.constraints.trim()}`);
  if (input.acceptanceCriteria?.length) {
    sections.push(`Acceptance Criteria:\n${input.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}`);
  }
  sections.push(
    [
      "Execution rules:",
      "- Execute the task thoroughly using your workspace tools and verify changes with tests/checks whenever applicable.",
      "- Do NOT ask the user directly. If you hit an ambiguity or design choice that genuinely requires a user or Lead decision, stop and report status 'needs_input' with the concrete options in 'question'.",
      '- End your final reply with a single <handoff>{"status":"done"|"needs_input"|"failed","summary":"...","changedFiles":["..."],"verification":"...","question":"optional"}</handoff> JSON block.',
    ].join("\n"),
  );
  return sections.join("\n\n");
}

function buildWorkerFollowUpPrompt(input: WorkerTaskInput, resumingFromNeedsInput: boolean): string {
  const header = resumingFromNeedsInput
    ? "Continuing with clarification / decision from Lead AI:"
    : "Follow-up / rework request from Lead AI (address all items and re-verify):";
  const parts = [header, input.task];
  if (input.acceptanceCriteria?.length) {
    parts.push(`Acceptance Criteria:\n${input.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}`);
  }
  parts.push(
    'Remember to end with <handoff>{"status":"done"|"needs_input"|"failed","summary":"...","changedFiles":["..."],"verification":"...","question":"optional"}</handoff>.',
  );
  return parts.join("\n\n");
}

export async function createSdkWorkerHandle(params: {
  cwd: string;
  agentDir: string;
  modelRegistry: ModelRegistry;
  workerRef: ModelReference;
  allowedTools: string[];
  parentSource: "local" | "channel";
  parentProjectTrusted: boolean;
  toolchainRuntime?: ToolchainRuntime;
  onSessionCreated?: (session: AgentSession) => void;
}): Promise<WorkerSessionHandle> {
  const precheckModel = params.modelRegistry.find(params.workerRef.provider, params.workerRef.modelId);
  if (
    !precheckModel ||
    retiredRadiusSelection(params.workerRef, () => precheckModel) ||
    precheckModel.api === "pi-virtual"
  ) {
    throw new Error(
      `WORKER_MODEL_UNAVAILABLE: Worker model ${params.workerRef.provider}/${params.workerRef.modelId} is unavailable. Review Multi-Agent settings.`,
    );
  }
  const workerManager = SessionManager.inMemory(params.cwd);
  setAgentSessionSource(workerManager, params.parentSource);
  const workerPolicy = new SessionToolPolicy(workerManager, params.allowedTools);
  const workerHistory = new SessionExecutionHistory(workerManager);
  await workerHistory.recover();
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" });
  settingsManager.setProjectTrusted?.(params.parentProjectTrusted);

  const workerPromptExtension = {
    name: "pi-desktop-worker-role",
    hidden: true,
    factory(pi: {
      on: (ev: "before_agent_start", fn: (e: { systemPrompt: string }) => { systemPrompt: string }) => void;
    }) {
      pi.on("before_agent_start", (event) => ({
        systemPrompt: [
          event.systemPrompt,
          "<pi-desktop-worker>",
          "You are the Worker AI operating inside an isolated sub-session for a Lead AI.",
          "Focus on accurate research, edits, and verification in the workspace. Never claim a command or test passed unless you actually ran it and observed it pass.",
          "</pi-desktop-worker>",
        ]
          .filter(Boolean)
          .join("\n\n"),
      }));
    },
  };

  // Let Desktop services build a real ModelRuntime (never pass ModelRegistry,
  // which lacks checkAuth and causes `this._modelRuntime.checkAuth is not a function`).
  const services = await createDesktopAgentSessionServices(
    {
      cwd: params.cwd,
      agentDir: params.agentDir,
      settingsManager,
      resourceLoaderOptions: {
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories: [workerPolicy.extension(), workerPromptExtension as never],
      },
    },
    { project: false, sessionManager: workerManager },
  );

  const model = services.modelRuntime.getModel(params.workerRef.provider, params.workerRef.modelId) ?? precheckModel;
  if (!model || retiredRadiusSelection(params.workerRef, () => model) || model.api === "pi-virtual") {
    throw new Error(
      `WORKER_MODEL_UNAVAILABLE: Worker model ${params.workerRef.provider}/${params.workerRef.modelId} is unavailable. Review Multi-Agent settings.`,
    );
  }

  const desktopTools = await createDesktopSessionTools(
    params.cwd,
    workerManager,
    services.settingsManager,
    workerHistory,
    params.toolchainRuntime ? { runtime: params.toolchainRuntime } : undefined,
  );

  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: workerManager,
    model,
    customTools: desktopTools.customTools,
    excludeTools: [...excludedPiTools(process.platform), ...EXCLUDED_WORKER_TOOLS],
  });

  const cleanupCallbacks: Array<() => void> = [];
  desktopTools.attach(
    {
      setToolchainSummary() {},
      onDestroy(cb: () => void) {
        cleanupCallbacks.push(cb);
      },
    } as never,
    workerPolicy,
  );
  workerPolicy.bind(session as unknown as AgentSessionLike);
  const available = new Set(session.getAllTools().map((tool) => tool.name));
  const active = params.allowedTools.filter((name) => available.has(name) && !EXCLUDED_WORKER_TOOLS.has(name));
  session.setActiveToolsByName(active);
  await session.bindExtensions({ mode: "rpc" });

  let lastAssistantText = "";
  const inner = session as unknown as AgentSession;
  params.onSessionCreated?.(inner);
  const unsubTracker = inner.subscribe((event) => {
    const ev = event as WorkerAgentEvent;
    if (ev.type === "message_end" && ev.message?.role === "assistant") {
      const text = extractTextFromMessageContent(ev.message.content);
      if (text) lastAssistantText = text;
    }
  });

  return {
    prompt: async (text: string) => {
      lastAssistantText = "";
      await inner.prompt(text, { source: "rpc" });
    },
    abort: async () => {
      await inner.abort();
    },
    subscribe: (listener) => inner.subscribe((event) => listener(event as WorkerAgentEvent)),
    getLastAssistantText: () => lastAssistantText,
    dispose: async () => {
      unsubTracker();
      for (const cleanup of cleanupCallbacks) cleanup();
      await disposeSdkSession(
        inner as unknown as AgentSessionLike,
        { abort: true, reason: "worker teardown" },
        undefined,
        () => workerHistory.flush(),
      );
    },
  };
}

export class WorkerSessionRunner {
  private readonly workersByParent = new Map<string, Map<string, WorkerRecord>>();
  private readonly seqByParent = new Map<string, number>();
  private readonly workerLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly createWorker: WorkerFactory = createSdkWorkerHandle) {}

  private parentMap(parentSessionId: string): Map<string, WorkerRecord> {
    let map = this.workersByParent.get(parentSessionId);
    if (!map) {
      map = new Map();
      this.workersByParent.set(parentSessionId, map);
    }
    return map;
  }

  private runWithWorkerLock<T>(parentSessionId: string, workerId: string, fn: () => Promise<T>): Promise<T> {
    const key = `${parentSessionId}:${workerId}`;
    const prev = this.workerLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.workerLocks.set(key, settled);
    void settled.finally(() => {
      if (this.workerLocks.get(key) === settled) this.workerLocks.delete(key);
    });
    return run;
  }

  async runTask(input: WorkerTaskInput): Promise<DelegationReport> {
    if (input.workerId) {
      return this.runWithWorkerLock(input.parentSessionId, input.workerId, () => this.executeTask(input));
    }
    return this.executeTask(input);
  }

  private async executeTask(input: WorkerTaskInput): Promise<DelegationReport> {
    if (!input.config.enabled || !input.config.worker) {
      throw new Error("MULTI_AGENT_DISABLED: Multi-agent mode or Worker model is not configured.");
    }
    const workers = this.parentMap(input.parentSessionId);
    const modelKey = `${input.config.worker.provider}/${input.config.worker.modelId}`;
    let record: WorkerRecord;
    let isContinuation = false;
    let resumingFromNeedsInput = false;

    if (input.workerId) {
      const existing = workers.get(input.workerId);
      if (!existing) {
        throw new Error(
          `UNKNOWN_WORKER: Worker "${input.workerId}" does not exist in this session. Omit workerId to start a new Worker.`,
        );
      }
      if (existing.modelKey !== modelKey) {
        throw new Error(
          `WORKER_MODEL_CHANGED: Worker "${input.workerId}" uses ${existing.modelKey}, while config now selects ${modelKey}. Omit workerId to start a Worker with the new model.`,
        );
      }
      isContinuation = true;
      resumingFromNeedsInput = existing.lastStatus === "needs_input";
      if (!resumingFromNeedsInput) {
        if (!input.config.autoRework) {
          throw new Error(
            "REWORK_DISABLED: Auto-rework is turned off. Stop delegating this task and report the current result to the user.",
          );
        }
        if (existing.reworkCount >= input.config.maxReworkRounds) {
          throw new Error(
            `REWORK_LIMIT_REACHED: Reached the limit of ${input.config.maxReworkRounds} rework round(s) for ${existing.workerId}. Stop delegating this task and summarize the current progress and unresolved errors for the user.`,
          );
        }
        existing.reworkCount += 1;
      }
      existing.turnCount += 1;
      record = existing;
    } else {
      const nextNum = (this.seqByParent.get(input.parentSessionId) ?? 0) + 1;
      this.seqByParent.set(input.parentSessionId, nextNum);
      const workerId = `worker-${String(nextNum).padStart(2, "0")}`;
      const rawSource = getAgentSessionSource(input.parentSessionManager);
      const parentSource = rawSource === "channel" ? "channel" : "local";
      const allowedTools = input.parentActiveTools.filter((name) => !EXCLUDED_WORKER_TOOLS.has(name));
      const handle = await this.createWorker({
        cwd: input.cwd,
        agentDir: input.agentDir ?? getAgentDir(),
        modelRegistry: input.modelRegistry,
        workerRef: input.config.worker,
        allowedTools,
        parentSource,
        parentProjectTrusted: input.parentProjectTrusted,
      });
      record = {
        workerId,
        modelKey,
        handle,
        reworkCount: 0,
        turnCount: 1,
        lastStatus: "done",
        totalTokens: 0,
      };
      workers.set(workerId, record);
    }

    const startedAt = Date.now();
    const steps: DelegationStep[] = [];
    const activeSteps = new Map<string, DelegationStep>();
    const turn = record.turnCount;
    const briefParts = [input.task];
    if (input.constraints?.trim()) briefParts.push(`Constraints: ${input.constraints.trim()}`);
    if (input.acceptanceCriteria?.length) briefParts.push(`Criteria: ${input.acceptanceCriteria.join("; ")}`);
    const brief = briefParts.join(" · ");

    const makeSnapshot = (
      status: DelegationReport["status"],
      extra: Partial<Pick<DelegationReport, "summary" | "changedFiles" | "verification" | "question">> = {},
    ): DelegationReport => ({
      workerId: record.workerId,
      title: input.title,
      model: modelKey,
      status,
      turn,
      maxReworkRounds: input.config.maxReworkRounds,
      summary: extra.summary ?? "",
      changedFiles: extra.changedFiles ?? [],
      verification: extra.verification ?? "",
      ...(extra.question ? { question: extra.question } : {}),
      tokens: record.totalTokens,
      elapsedMs: Date.now() - startedAt,
      steps: [...steps],
      brief,
    });

    const initialStatus: DelegationReport["status"] =
      isContinuation && !resumingFromNeedsInput ? "reworking" : "running";
    input.onUpdate?.(makeSnapshot(initialStatus));

    let lastProgressAt = 0;
    const unsubscribe = record.handle.subscribe((event) => {
      if (event.type === "tool_execution_start") {
        const step: DelegationStep = {
          tool: event.toolName,
          text: summarizeToolArgs(event.toolName, event.args),
          state: "run",
          turn,
        };
        activeSteps.set(event.toolCallId, step);
        steps.push(step);
        if (steps.length > MAX_REPORT_STEPS) steps.shift();
        lastProgressAt = Date.now();
        input.onUpdate?.(makeSnapshot(initialStatus));
      } else if (event.type === "tool_execution_update") {
        const step = activeSteps.get(event.toolCallId);
        const now = Date.now();
        if (step && now - lastProgressAt >= 350) {
          const partial = event.partialResult as { content?: Array<{ type?: string; text?: string }> } | undefined;
          const text = partial?.content
            ?.filter((item) => item?.type === "text" && typeof item.text === "string")
            .map((item) => item.text ?? "")
            .join("\n");
          const lastLine = text
            ?.split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean)
            .at(-1);
          if (lastLine) {
            step.text = truncateText(lastLine, 96);
            lastProgressAt = now;
            input.onUpdate?.(makeSnapshot(initialStatus));
          }
        }
      } else if (event.type === "tool_execution_end") {
        const step = activeSteps.get(event.toolCallId);
        if (step) {
          step.state = event.isError ? "err" : "ok";
          activeSteps.delete(event.toolCallId);
          lastProgressAt = Date.now();
          input.onUpdate?.(makeSnapshot(initialStatus));
        }
      } else if (event.type === "message_end" && event.message?.role === "assistant" && event.message.usage) {
        const u = event.message.usage;
        const msgTokens = u.totalTokens ?? u.input + u.output + u.cacheRead + u.cacheWrite;
        record.totalTokens += msgTokens;
        input.onUsage?.(
          event.message.provider ?? input.config.worker!.provider,
          event.message.model ?? input.config.worker!.modelId,
          { ...u, totalTokens: msgTokens },
          record.workerId,
        );
      }
    });

    const onAbort = () => {
      void record.handle.abort().catch(() => undefined);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      input.signal?.throwIfAborted();
      const promptText = isContinuation
        ? buildWorkerFollowUpPrompt(input, resumingFromNeedsInput)
        : buildWorkerInitialPrompt(input);
      await record.handle.prompt(promptText);
      input.signal?.throwIfAborted();

      const parsed = parseWorkerHandoff(record.handle.getLastAssistantText());
      record.lastStatus = parsed.status;
      const report = makeSnapshot(parsed.status === "needs_input" ? "waiting_user" : parsed.status, parsed);
      input.onUpdate?.(report);
      return { ...report, status: parsed.status };
    } catch (error) {
      record.lastStatus = "failed";
      const message = input.signal?.aborted
        ? "Worker execution was aborted."
        : error instanceof Error
          ? error.message
          : String(error);
      const report = makeSnapshot("failed", { summary: message });
      input.onUpdate?.(report);
      if (input.signal?.aborted) throw error;
      return report;
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      unsubscribe();
    }
  }

  async disposeParent(parentSessionId: string): Promise<void> {
    const map = this.workersByParent.get(parentSessionId);
    this.workersByParent.delete(parentSessionId);
    this.seqByParent.delete(parentSessionId);
    if (!map) return;
    await Promise.allSettled([...map.values()].map((entry) => entry.handle.dispose()));
  }
}

export const defaultWorkerRunner = new WorkerSessionRunner();
