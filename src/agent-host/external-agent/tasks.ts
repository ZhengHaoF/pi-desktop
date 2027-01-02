/**
 * ExternalTaskRegistry (Stage 3b) — tracks externally created sessions and
 * delegated tasks for the external-agent MCP plane.
 *
 * Delegated tasks run through a FIFO queue capped at
 * `EXTERNAL_AGENT_MAX_CONCURRENT_TASKS` concurrently running delegate tasks.
 * When a slot frees, the registry invokes the `onStart` callback (installed
 * by the delegate tools), which creates the desktop session (or sends a
 * queued resume prompt) through the Host `agent.new` / `agent.command` RPCs.
 * Sessions created directly via `pi_session_create` are registered
 * synchronously and never consume a delegate slot.
 */
import { randomUUID } from "node:crypto";
import { EXTERNAL_AGENT_MAX_CONCURRENT_TASKS } from "./policy.ts";
import type { ExternalSessionMode } from "./session-mode.ts";

export type ExternalTaskKind = "delegate" | "session";
export type ExternalTaskStatus =
  "queued" | "running" | "waiting_user" | "done" | "needs_input" | "failed" | "interrupted";

/** Audit trail of an automatic model fallback that finished (or continued) a task. */
export interface ExternalTaskFallbackInfo {
  /** `provider/modelId` of the model whose turn exhausted Pi's retries. */
  from: string;
  /** `provider/modelId` the same session was switched to. */
  to: string;
  /** Short provider error text that triggered the fallback. */
  reason: string;
}

export interface ExternalTaskHandoff {
  status: "done" | "needs_input" | "failed";
  summary: string;
  evidence: string;
  changedFiles: string[];
  verification: string;
  question?: string;
  /** Present when this outcome came from a session that fell back to another model. */
  fallback?: ExternalTaskFallbackInfo;
}

/**
 * Per-task delegate runtime context, stored on the registry entry so it
 * survives MCP server/tool-factory restarts over the host-lifetime registry.
 * Never exposed in task copies returned to callers (see `copyTask`).
 */
export interface ExternalTaskDelegateContext {
  title: string;
  task: string;
  constraints?: string;
  acceptanceCriteria?: string[];
  cwd?: string;
  projectId?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  mode: ExternalSessionMode;
  profileName?: string;
  /** Resume prompt waiting for a free concurrency slot. */
  pendingPrompt?: string;
  /** requestId of the pending ask that put the task in `waiting_user`. */
  pendingAskRequestId?: string;
  /** Guards concurrent event-driven/poll finalization of this task. */
  finalizing?: boolean;
  /** In-flight finalization shared by the event path and wait polls. */
  finalizePromise?: Promise<void>;
  /** Max one automatic model fallback per task run (never reset by rework rounds). */
  fallbackAttempted?: boolean;
  fallbackInfo?: ExternalTaskFallbackInfo;
  /**
   * The fallback turn was requested but has not started yet. Finalization stays
   * paused until `agent_start` (or a running poll) proves the continuation began,
   * so the failed original turn cannot settle the task twice while it is in flight.
   */
  fallbackContinuationPending?: boolean;
  /** Safety deadline for `fallbackContinuationPending` (a prompt that never starts). */
  fallbackContinuationDeadline?: number;
}

export interface ExternalTask {
  taskId: string;
  sessionId?: string;
  kind: ExternalTaskKind;
  mode: ExternalSessionMode;
  profile?: string;
  status: ExternalTaskStatus;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  rounds: number;
  lastHandoff?: ExternalTaskHandoff;
  title?: string;
  /** Set while a fallback continuation is running and kept on the final task copy. */
  fallback?: ExternalTaskFallbackInfo;
  delegateContext?: ExternalTaskDelegateContext;
}

export type ExternalTaskInit = Omit<ExternalTask, "taskId" | "status" | "createdAt" | "rounds"> & {
  /** Caller-supplied id (lets the tools register per-task context before `onStart` fires). */
  taskId?: string;
  status?: ExternalTaskStatus;
  rounds?: number;
};

export type ExternalTaskUpdateListener = (task: ExternalTask) => void;
export type ExternalTaskStartHandler = (task: ExternalTask) => Promise<void> | void;

const TERMINAL_STATUSES: ReadonlySet<ExternalTaskStatus> = new Set(["done", "needs_input", "failed", "interrupted"]);

/** Statuses that hold a concurrency slot (delegate kind only). */
function holdsSlot(task: ExternalTask): boolean {
  return task.kind === "delegate" && (task.status === "running" || task.status === "waiting_user");
}

export function isTerminalExternalTaskStatus(status: ExternalTaskStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export interface ExternalTaskRegistryOptions {
  maxConcurrent?: number;
  onStart?: ExternalTaskStartHandler;
  /** Injectable clock/id source for tests. */
  now?: () => number;
  newId?: () => string;
}

export class ExternalTaskRegistry {
  private readonly tasks = new Map<string, ExternalTask>();
  private readonly listeners = new Set<ExternalTaskUpdateListener>();
  private readonly sessionReadyWaiters = new Map<string, Array<(task: ExternalTask) => void>>();
  private pumping = false;

  /**
   * Invoked when a queued delegate task gets a free slot. Installed by the
   * delegate tools factory (which owns the RPC port); may be reassigned when
   * the MCP server restarts with a fresh tools factory.
   */
  onStart: ExternalTaskStartHandler | undefined;

  constructor(private readonly options: ExternalTaskRegistryOptions = {}) {
    this.onStart = options.onStart;
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? EXTERNAL_AGENT_MAX_CONCURRENT_TASKS));
  }

  private readonly maxConcurrent: number;

  get maxRunning(): number {
    return this.maxConcurrent;
  }

  /** Number of delegate tasks currently holding a concurrency slot. */
  runningCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) if (holdsSlot(task)) count += 1;
    return count;
  }

  /**
   * Register a task. Delegate tasks start immediately when a slot is free
   * (status `running`, `onStart` invoked) or wait FIFO in `queued`.
   * Session-kind tasks are recorded as-is (already created by the caller).
   */
  enqueue(init: ExternalTaskInit): ExternalTask {
    const now = this.options.now?.() ?? Date.now();
    const task: ExternalTask = {
      ...init,
      taskId: init.taskId ?? this.options.newId?.() ?? randomUUID(),
      status: init.status ?? "queued",
      createdAt: now,
      rounds: init.rounds ?? 0,
    };
    this.tasks.set(task.taskId, task);
    this.notify(task);
    this.pump();
    return this.copyTask(task);
  }

  /**
   * Register an already-created external session (from `pi_session_create`).
   * The session counts as external from this moment on, which is what arms
   * approval auto-approval for it.
   */
  registerSession(init: Omit<ExternalTaskInit, "kind"> & { sessionId: string }): ExternalTask {
    return this.enqueue({ ...init, kind: "session" });
  }

  get(taskId: string): ExternalTask | undefined {
    const task = this.tasks.get(taskId);
    return task ? this.copyTask(task) : undefined;
  }

  getBySessionId(sessionId: string): ExternalTask | undefined {
    for (const task of this.tasks.values()) {
      if (task.sessionId === sessionId) return this.copyTask(task);
    }
    return undefined;
  }

  list(status?: ExternalTaskStatus): ExternalTask[] {
    return [...this.tasks.values()]
      .filter((task) => status === undefined || task.status === status)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((task) => this.copyTask(task));
  }

  private copyTask(task: ExternalTask): ExternalTask {
    const copy: ExternalTask = { ...task };
    delete copy.delegateContext;
    return copy;
  }

  /** Live delegate runtime context for a task (host-lifetime, restart-safe). */
  getDelegateContext(taskId: string): ExternalTaskDelegateContext | undefined {
    return this.tasks.get(taskId)?.delegateContext;
  }

  setDelegateContext(taskId: string, context: ExternalTaskDelegateContext): void {
    const task = this.tasks.get(taskId);
    if (task) task.delegateContext = context;
  }

  updateDelegateContext(
    taskId: string,
    patch: Partial<ExternalTaskDelegateContext>,
  ): ExternalTaskDelegateContext | undefined {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;
    task.delegateContext = { ...(task.delegateContext ?? ({} as ExternalTaskDelegateContext)), ...patch };
    return task.delegateContext;
  }

  /**
   * Install the `onStart` handler idempotently: re-registering the same
   * handler is a no-op, a new handler (fresh tools factory after restart)
   * replaces the old one and re-pumps queued tasks. Passing `undefined`
   * clears the handler (tools dispose).
   */
  setStartHandler(handler: ExternalTaskStartHandler | undefined): void {
    if (this.onStart === handler) return;
    this.onStart = handler;
    if (handler) this.pump();
  }

  /** Re-run queued-task dispatch (e.g. after a new tools factory registers). */
  kick(): void {
    this.pump();
  }

  /** True when `sessionId` belongs to a session created through this plane. */
  isExternalSession(sessionId: string): boolean {
    for (const task of this.tasks.values()) {
      if (task.sessionId === sessionId) return true;
    }
    return false;
  }

  /**
   * Apply a partial update, notify listeners, and pump the queue when a
   * slot freed. `endedAt` is stamped when a task reaches a terminal status
   * without one; `startedAt` when it first enters a slot-holding status.
   */
  update(taskId: string, patch: Partial<Omit<ExternalTask, "taskId" | "createdAt">>): ExternalTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`unknown external task: ${taskId}`);
    const now = this.options.now?.() ?? Date.now();
    Object.assign(task, patch);
    if (task.startedAt === undefined && holdsSlot(task)) {
      task.startedAt = now;
    }
    if (isTerminalExternalTaskStatus(task.status) && task.endedAt === undefined) {
      task.endedAt = now;
    }
    this.notify(task);
    if (task.sessionId !== undefined) this.resolveSessionWaiters(task);
    this.pump();
    return this.copyTask(task);
  }

  /** Subscribe to task changes; returns an unsubscribe function. */
  onUpdate(listener: ExternalTaskUpdateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Resolve once the task has a `sessionId` (its `onStart` created the
   * session) or reaches a terminal status before that. Used by the tools to
   * await session creation without polling.
   */
  whenSessionReady(taskId: string): Promise<ExternalTask> {
    const task = this.tasks.get(taskId);
    if (!task) return Promise.reject(new Error(`unknown external task: ${taskId}`));
    if (task.sessionId !== undefined || isTerminalExternalTaskStatus(task.status)) {
      return Promise.resolve(this.copyTask(task));
    }
    return new Promise((resolve) => {
      const waiters = this.sessionReadyWaiters.get(taskId) ?? [];
      waiters.push(resolve);
      this.sessionReadyWaiters.set(taskId, waiters);
    });
  }

  private resolveSessionWaiters(task: ExternalTask): void {
    const waiters = this.sessionReadyWaiters.get(task.taskId);
    if (!waiters || waiters.length === 0) return;
    this.sessionReadyWaiters.delete(task.taskId);
    for (const resolve of waiters) resolve(this.copyTask(task));
  }

  private notify(task: ExternalTask): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(this.copyTask(task));
      } catch {
        /* one bad listener must not starve the others */
      }
    }
  }

  /**
   * Start queued delegate tasks (oldest first) while slots are free. The
   * task is marked `running` before `onStart` runs so re-entrant updates
   * from the start handler observe a consistent state.
   */
  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      const queued = [...this.tasks.values()]
        .filter((task) => task.kind === "delegate" && task.status === "queued")
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const task of queued) {
        if (this.runningCount() >= this.maxConcurrent) break;
        const handler = this.onStart;
        // No handler (tools disposed): leave queued so a later factory can start it.
        if (!handler) break;
        task.status = "running";
        task.startedAt = task.startedAt ?? this.options.now?.() ?? Date.now();
        this.notify(task);
        try {
          const result = handler(this.copyTask(task));
          if (result && typeof result.catch === "function") {
            result.catch((error: unknown) => {
              const current = this.tasks.get(task.taskId);
              if (current && current.status === "running") {
                this.update(task.taskId, {
                  status: "failed",
                  lastHandoff: {
                    status: "failed",
                    summary: `external task failed to start: ${error instanceof Error ? error.message : String(error)}`,
                    evidence: "",
                    changedFiles: [],
                    verification: "",
                  },
                });
              }
            });
          }
        } catch (error) {
          this.update(task.taskId, {
            status: "failed",
            lastHandoff: {
              status: "failed",
              summary: `external task failed to start: ${error instanceof Error ? error.message : String(error)}`,
              evidence: "",
              changedFiles: [],
              verification: "",
            },
          });
        }
      }
    } finally {
      this.pumping = false;
    }
  }
}
