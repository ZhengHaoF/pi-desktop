/**
 * When a scheduled task runs next.
 *
 * Three deliberately narrow cadences instead of cron: the UI never has to
 * teach a DSL, and there is no expression to parse, validate or migrate. All
 * arithmetic is local wall-clock time (`Date` getters/setters), so a task set
 * for 09:00 keeps firing at 09:00 across timezone changes and DST shifts
 * instead of drifting by the offset.
 */

import type { ScheduledTaskCadence } from "../../contract/scheduled-tasks";

export type { ScheduledTaskCadence } from "../../contract/scheduled-tasks";

const MINUTE_MS = 60_000;

function assertClock(value: number, max: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${label} must be an integer between 0 and ${max}`);
  }
}

/** Validate at the write boundary so a bad config can never arm a busy loop. */
export function assertCadence(cadence: ScheduledTaskCadence): void {
  switch (cadence.kind) {
    case "daily":
      assertClock(cadence.hour, 23, "hour");
      assertClock(cadence.minute, 59, "minute");
      return;
    case "weekly":
      assertClock(cadence.weekday, 6, "weekday");
      assertClock(cadence.hour, 23, "hour");
      assertClock(cadence.minute, 59, "minute");
      return;
    case "every-hours":
      if (!Number.isInteger(cadence.hours) || cadence.hours < 1 || cadence.hours > 23) {
        throw new RangeError("hours must be an integer between 1 and 23");
      }
      return;
  }
}

/**
 * The first instant strictly after `from` that matches the cadence.
 *
 * `from` is passed in rather than read from the clock so the caller (and the
 * tests) own "now"; every branch returns a value greater than `from`, which is
 * what keeps the scheduler from re-arming on the instant it just fired.
 */
export function nextRunAt(cadence: ScheduledTaskCadence, from: number): number {
  assertCadence(cadence);
  switch (cadence.kind) {
    case "daily": {
      const target = new Date(from);
      target.setHours(cadence.hour, cadence.minute, 0, 0);
      if (target.getTime() <= from) target.setDate(target.getDate() + 1);
      return target.getTime();
    }
    case "weekly": {
      const target = new Date(from);
      target.setHours(cadence.hour, cadence.minute, 0, 0);
      target.setDate(target.getDate() + ((cadence.weekday - target.getDay() + 7) % 7));
      if (target.getTime() <= from) target.setDate(target.getDate() + 7);
      return target.getTime();
    }
    case "every-hours": {
      // Anchored to the epoch, so an interval keeps the same phase across
      // restarts and two tasks with the same period stay aligned.
      const step = cadence.hours * 60 * MINUTE_MS;
      return (Math.floor(from / step) + 1) * step;
    }
  }
}
