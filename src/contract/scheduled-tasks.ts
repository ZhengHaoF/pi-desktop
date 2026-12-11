/**
 * Contract for project-scoped scheduled tasks.
 *
 * A task is deliberately narrower than a general cron job: it belongs to one
 * local project directory and, when due, opens a fresh conversation there and
 * submits one prompt. The cadence union is the whole scheduling language.
 */

export type ScheduledTaskCadence =
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; weekday: number; hour: number; minute: number }
  | { kind: "every-hours"; hours: number };

/**
 * A model pinned to one task. Absent/null means the run follows the same
 * default model a newly opened conversation would use.
 */
export interface ScheduledTaskModelSelection {
  provider: string;
  modelId: string;
}

export type ScheduledTaskOutcome = "ok" | "failed" | "skipped";

export interface ScheduledTaskLastRun {
  outcome: ScheduledTaskOutcome;
  /** Epoch milliseconds at which the run finished. */
  at: number;
  error?: string;
  /** Conversation produced by the run, when it got far enough to open one. */
  sessionId?: string;
}

export interface ScheduledTask {
  id: string;
  projectId: string;
  /** Local working directory for the conversation opened by each run. */
  cwd: string;
  name: string;
  prompt: string;
  cadence: ScheduledTaskCadence;
  model?: ScheduledTaskModelSelection | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

/** A task as presented by the host, including derived scheduling state. */
export interface ScheduledTaskView extends ScheduledTask {
  /** Next instant the task will be considered, or null while disabled. */
  nextRunAt: number | null;
  lastRun?: ScheduledTaskLastRun;
}

export interface ScheduledTasksSnapshot {
  tasks: ScheduledTaskView[];
}

export interface ScheduledTaskDraft {
  id?: string;
  projectId: string;
  cwd: string;
  name: string;
  prompt: string;
  cadence: ScheduledTaskCadence;
  model?: ScheduledTaskModelSelection | null;
  enabled: boolean;
}

export interface ScheduledTaskRunResult {
  taskId: string;
  outcome: ScheduledTaskOutcome;
  sessionId?: string;
  startedAt: number;
  finishedAt: number;
  error?: string;
}
