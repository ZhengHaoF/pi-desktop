import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { RpcServer } from "../../contract/rpc";
import type {
  ScheduledTaskDraft,
  ScheduledTaskRunResult,
  ScheduledTaskView,
  ScheduledTasksSnapshot,
} from "../../contract/scheduled-tasks";
import { ScheduledTaskRunner, type ScheduledSessionStarter } from "./scheduled-task-runner";
import { ScheduledTaskScheduler, type TimerHandle } from "./scheduled-task-scheduler";
import { ScheduledTaskStore, normalizeScheduledTaskDraft, type ScheduledTaskRecord } from "./scheduled-task-store";

export interface ScheduledTaskManagerOptions {
  dataDirectory?: string;
  store?: ScheduledTaskStore;
  startSession?: ScheduledSessionStarter;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  validateCwd?: (cwd: string) => void;
}

function userDataPath(): string {
  return (
    process.env.PI_DESKTOP_USER_DATA?.trim() ||
    (process.env.PI_CODING_AGENT_DIR ? path.join(process.env.PI_CODING_AGENT_DIR, "desktop") : "") ||
    path.join(homedir(), ".pi", "desktop")
  );
}

function assertUsableCwd(cwd: string): void {
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    throw new Error(`Scheduled task working directory does not exist: ${cwd}`);
  }
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
  return value.trim();
}

/**
 * Owns scheduled-task persistence, scheduling and run recording.
 *
 * The scheduler arms only enabled tasks. Every mutation goes through here so
 * the persisted list, the armed timers and the renderer snapshot cannot drift
 * apart: persist first, then re-arm, then tell the UI.
 */
export class ScheduledTaskManager {
  private readonly server: Pick<RpcServer, "emit">;
  private readonly store: ScheduledTaskStore;
  private readonly runner: ScheduledTaskRunner;
  private readonly scheduler: ScheduledTaskScheduler;
  private readonly validateCwd: (cwd: string) => void;
  private initialized = false;

  constructor(server: Pick<RpcServer, "emit">, options: ScheduledTaskManagerOptions = {}) {
    this.server = server;
    const base = options.dataDirectory ?? userDataPath();
    this.store = options.store ?? new ScheduledTaskStore(path.join(base, "scheduled-tasks.json"));
    this.validateCwd = options.validateCwd ?? assertUsableCwd;
    this.runner = new ScheduledTaskRunner({
      ...(options.startSession ? { startSession: options.startSession } : {}),
      ...(options.now ? { now: options.now } : {}),
      onRun: (result) => this.recordRun(result),
    });
    this.scheduler = new ScheduledTaskScheduler({
      runner: this.runner,
      ...(options.now ? { now: options.now } : {}),
      ...(options.setTimer ? { setTimer: options.setTimer } : {}),
      ...(options.clearTimer ? { clearTimer: options.clearTimer } : {}),
      onError: (error) => this.log(`run failed: ${error instanceof Error ? error.message : String(error)}`),
    });
    this.refreshSchedule();
    this.initialized = true;
  }

  initialize(): Promise<void> {
    if (!this.initialized) {
      this.refreshSchedule();
      this.initialized = true;
    }
    return Promise.resolve();
  }

  shutdown(): void {
    this.scheduler.dispose();
    this.initialized = false;
  }

  list(projectId: string, cwd: string): ScheduledTasksSnapshot {
    const resolvedProjectId = requiredString(projectId, "Scheduled task projectId");
    const resolvedCwd = path.resolve(requiredString(cwd, "Scheduled task cwd"));
    return {
      tasks: this.store.list(resolvedProjectId, resolvedCwd).map((task) => this.toView(task)),
    };
  }

  upsert(draft: ScheduledTaskDraft): ScheduledTasksSnapshot {
    this.validateCwd(normalizeScheduledTaskDraft(draft).cwd);
    const stored = this.store.upsert(draft);
    this.refreshSchedule();
    this.emitChanged(stored);
    return this.list(stored.projectId, stored.cwd);
  }

  remove(projectId: string, cwd: string, taskId: string): ScheduledTasksSnapshot {
    const resolvedProjectId = requiredString(projectId, "Scheduled task projectId");
    const resolvedCwd = path.resolve(requiredString(cwd, "Scheduled task cwd"));
    const resolvedTaskId = requiredString(taskId, "Scheduled task id");
    if (!this.store.remove(resolvedProjectId, resolvedCwd, resolvedTaskId)) {
      throw new Error(`Scheduled task not found: ${resolvedTaskId}`);
    }
    this.refreshSchedule();
    this.emitChanged({ projectId: resolvedProjectId, cwd: resolvedCwd });
    return this.list(resolvedProjectId, resolvedCwd);
  }

  setEnabled(projectId: string, cwd: string, taskId: string, enabled: boolean): ScheduledTasksSnapshot {
    const resolvedProjectId = requiredString(projectId, "Scheduled task projectId");
    const resolvedCwd = path.resolve(requiredString(cwd, "Scheduled task cwd"));
    const resolvedTaskId = requiredString(taskId, "Scheduled task id");
    const updated = this.store.setEnabled(resolvedProjectId, resolvedCwd, resolvedTaskId, enabled);
    if (!updated) throw new Error(`Scheduled task not found: ${resolvedTaskId}`);
    this.refreshSchedule();
    this.emitChanged(updated);
    return this.list(resolvedProjectId, resolvedCwd);
  }

  async runNow(projectId: string, cwd: string, taskId: string): Promise<{ result: ScheduledTaskRunResult }> {
    const resolvedProjectId = requiredString(projectId, "Scheduled task projectId");
    const resolvedCwd = path.resolve(requiredString(cwd, "Scheduled task cwd"));
    const resolvedTaskId = requiredString(taskId, "Scheduled task id");
    const task = this.store.list(resolvedProjectId, resolvedCwd).find((item) => item.id === resolvedTaskId);
    if (!task) throw new Error(`Scheduled task not found: ${resolvedTaskId}`);
    this.validateCwd(task.cwd);
    const result = await this.runner.run(this.toSpec(task));
    return { result };
  }

  private recordRun(result: ScheduledTaskRunResult): void {
    const updated = this.store.recordRun(result.taskId, {
      outcome: result.outcome,
      at: result.finishedAt,
      ...(result.error ? { error: result.error } : {}),
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    });
    if (updated) this.emitChanged(updated);
  }

  private refreshSchedule(): void {
    this.scheduler.apply(
      this.store
        .all()
        .filter((task) => task.enabled)
        .map((task) => ({ spec: this.toSpec(task), cadence: task.cadence })),
    );
  }

  private toSpec(task: ScheduledTaskRecord) {
    return {
      id: task.id,
      projectId: task.projectId,
      cwd: task.cwd,
      prompt: task.prompt,
      ...(task.model ? { model: { ...task.model } } : {}),
    };
  }

  private toView(task: ScheduledTaskRecord): ScheduledTaskView {
    const { lastRun, ...rest } = task;
    return structuredClone({
      ...rest,
      nextRunAt: task.enabled ? this.scheduler.nextRunAtFor(task.id) : null,
      ...(lastRun ? { lastRun } : {}),
    });
  }

  private emitChanged(target: Pick<ScheduledTaskRecord, "projectId" | "cwd">): void {
    try {
      this.server.emit("scheduledTasks.changed", "*", { projectId: target.projectId, cwd: target.cwd });
    } catch (error) {
      this.log(`failed to emit scheduledTasks.changed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private log(message: string): void {
    try {
      process.parentPort?.postMessage({ type: "log", message: `[scheduled-tasks] ${message}` });
    } catch {
      /* ignore */
    }
  }
}
