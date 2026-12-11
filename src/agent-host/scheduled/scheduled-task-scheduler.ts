import { assertCadence, nextRunAt, type ScheduledTaskCadence } from "./cadence";
import type { ScheduledTaskRunResult, ScheduledTaskRunner, ScheduledTaskSpec } from "./scheduled-task-runner";

export interface ScheduledTaskEntry {
  spec: ScheduledTaskSpec;
  cadence: ScheduledTaskCadence;
}

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface ScheduledTaskSchedulerOptions {
  runner: Pick<ScheduledTaskRunner, "run">;
  now?: () => number;
  /** Injected so tests drive the clock without real waiting. */
  setTimer?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  onRun?: (result: ScheduledTaskRunResult) => void;
  onError?: (error: unknown) => void;
}

interface Armed {
  spec: ScheduledTaskSpec;
  cadence: ScheduledTaskCadence;
  nextAt: number;
}

/** setTimeout fires immediately past this, so long waits are re-armed instead. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * How late a wake-up may be and still count as on time.
 *
 * A suspended machine wakes with the timer overdue, and setTimeout then fires it
 * immediately. Without this grace the 09:00 task would run the moment a laptop
 * is opened at 23:00 — the catch-up behaviour this feature deliberately does not
 * have. Anything later than the grace is a missed window: roll forward, do not
 * run. The grace is small enough to be a jitter allowance, not a schedule.
 */
const MISSED_RUN_GRACE_MS = 60_000;

/**
 * Drives every scheduled task from a single `setTimeout` chain aimed at the
 * earliest due task.
 *
 * One chain, not one timer per task: a long `setInterval` drifts, and a machine
 * that suspends for hours would otherwise wake to a burst of overdue timers.
 * Because the delay is recomputed from the clock on every arm, a missed window
 * simply rolls forward to the next one — "only fires while running, never
 * catches up" needs no extra branch.
 */
export class ScheduledTaskScheduler {
  private readonly runner: Pick<ScheduledTaskRunner, "run">;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;
  private readonly onRun?: (result: ScheduledTaskRunResult) => void;
  private readonly onError?: (error: unknown) => void;
  private armed: Armed[] = [];
  private timer: TimerHandle | null = null;
  private disposed = false;

  constructor(options: ScheduledTaskSchedulerOptions) {
    this.runner = options.runner;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
    this.onRun = options.onRun;
    this.onError = options.onError;
  }

  /** Replace the whole task list; the next due task is recomputed from scratch. */
  apply(entries: readonly ScheduledTaskEntry[]): void {
    if (this.disposed) return;
    const now = this.now();
    this.armed = entries.map((entry) => {
      // A config error must surface here, at the write boundary, not inside a
      // timer callback hours later where nobody is watching.
      assertCadence(entry.cadence);
      return { spec: entry.spec, cadence: entry.cadence, nextAt: nextRunAt(entry.cadence, now) };
    });
    this.arm();
  }

  /** The next instant this scheduler will wake, or null when nothing is armed. */
  nextWakeAt(): number | null {
    return this.armed.reduce<number | null>(
      (earliest, entry) => (earliest === null || entry.nextAt < earliest ? entry.nextAt : earliest),
      null,
    );
  }

  /** The next instant one task will be considered, or null when it is not armed. */
  nextRunAtFor(taskId: string): number | null {
    return this.armed.find((entry) => entry.spec.id === taskId)?.nextAt ?? null;
  }

  dispose(): void {
    this.disposed = true;
    this.disarm();
    this.armed = [];
  }

  private disarm(): void {
    if (this.timer === null) return;
    this.clearTimer(this.timer);
    this.timer = null;
  }

  private arm(): void {
    this.disarm();
    if (this.disposed) return;
    const nextAt = this.nextWakeAt();
    if (nextAt === null) return;
    const delay = Math.max(0, Math.min(nextAt - this.now(), MAX_TIMER_DELAY_MS));
    this.timer = this.setTimer(() => this.fire(), delay);
  }

  private fire(): void {
    this.timer = null;
    if (this.disposed) return;
    const now = this.now();
    const due = this.armed.filter((entry) => entry.nextAt <= now);
    const runnable: Armed[] = [];
    for (const entry of due) {
      const lateness = now - entry.nextAt;
      // Roll forward before running: a task that throws or takes a long time
      // must not leave `nextAt` in the past and re-fire in a tight loop.
      entry.nextAt = nextRunAt(entry.cadence, now);
      // A window missed by more than the grace is dropped, never replayed.
      if (lateness <= MISSED_RUN_GRACE_MS) runnable.push(entry);
    }
    this.arm();
    for (const entry of runnable) {
      // Runs are independent and may outlive the next wake, so they are not
      // awaited; concurrency limits belong to the runner.
      void this.runner.run(entry.spec).then(
        (result) => this.onRun?.(result),
        (error) => this.onError?.(error),
      );
    }
  }
}
