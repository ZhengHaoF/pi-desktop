import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { ScheduledTaskScheduler } = await importTestBundle("scheduled-task-scheduler", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "scheduled-task-scheduler.ts")],
});

/**
 * Fake clock + timer queue. The scheduler only ever sees `now`/`setTimer`/
 * `clearTimer`, so the whole timing contract is verifiable without waiting.
 */
function createClock(start = Date.UTC(2026, 2, 10, 0, 0)) {
  let current = start;
  let nextHandle = 1;
  const timers = new Map();

  return {
    now: () => current,
    setTimer: (callback, delayMs) => {
      const handle = nextHandle++;
      timers.set(handle, { callback, dueAt: current + delayMs });
      return handle;
    },
    clearTimer: (handle) => void timers.delete(handle),
    pending: () => timers.size,
    advanceTo(target) {
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.dueAt <= target);
        if (due.length === 0) break;
        due.sort((left, right) => left[1].dueAt - right[1].dueAt);
        const [handle, timer] = due[0];
        timers.delete(handle);
        current = Math.max(current, timer.dueAt);
        timer.callback();
      }
      current = target;
    },
    /**
     * Model machine suspension: no timer fires while asleep, and the overdue one
     * fires once on wake — which is what a real `setTimeout` does.
     */
    sleepTo(target) {
      current = target;
      const overdue = [...timers.entries()].filter(([, timer]) => timer.dueAt <= target);
      for (const [handle, timer] of overdue) {
        timers.delete(handle);
        timer.callback();
      }
    },
  };
}

const task = (id, extra = {}) => ({ id, cwd: `/projects/${id}`, prompt: `run ${id}`, ...extra });

function createScheduler(clock, runImpl = async () => ({ outcome: "ok" })) {
  const runs = [];
  const errors = [];
  const scheduler = new ScheduledTaskScheduler({
    runner: {
      run: (spec) => {
        runs.push(spec);
        return runImpl(spec);
      },
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onRun: (result) => runs.push({ result }),
    onError: (error) => errors.push(error),
  });
  return { scheduler, runs, errors };
}

test("fires a due task and re-arms for the next occurrence", async () => {
  const clock = createClock();
  const { scheduler, runs } = createScheduler(clock);
  // Every hour, anchored to the epoch: the first boundary is 01:00.
  scheduler.apply([{ spec: task("a"), cadence: { kind: "every-hours", hours: 1 } }]);
  assert.equal(clock.pending(), 1, "exactly one timer is armed");

  clock.advanceTo(Date.UTC(2026, 2, 10, 0, 59));
  assert.deepEqual(runs, [], "nothing runs before it is due");

  clock.advanceTo(Date.UTC(2026, 2, 10, 1, 0));
  assert.deepEqual(
    runs.map((entry) => entry.id),
    ["a"],
  );
  assert.equal(clock.pending(), 1, "the chain re-armed after firing");
  scheduler.dispose();
});

test("one wake drives every task that is due at the same instant", () => {
  const clock = createClock();
  const { scheduler, runs } = createScheduler(clock);
  scheduler.apply([
    { spec: task("a"), cadence: { kind: "every-hours", hours: 1 } },
    { spec: task("b"), cadence: { kind: "every-hours", hours: 1 } },
  ]);
  clock.advanceTo(Date.UTC(2026, 2, 10, 1, 0));
  assert.deepEqual(runs.map((entry) => entry.id).sort(), ["a", "b"]);
  scheduler.dispose();
});

test("a window missed while the machine slept is dropped, not replayed", () => {
  const clock = createClock();
  const { scheduler, runs } = createScheduler(clock);
  scheduler.apply([{ spec: task("a"), cadence: { kind: "every-hours", hours: 1 } }]);
  // Asleep from 00:00 to 14:00: the 01:00 run is long gone. Waking must not
  // open a conversation while nobody asked for one.
  clock.sleepTo(Date.UTC(2026, 2, 10, 14, 0));
  assert.deepEqual(runs, [], "an overdue window is skipped, not caught up");
  assert.equal(scheduler.nextWakeAt(), Date.UTC(2026, 2, 10, 15, 0), "the chain resumed at the next boundary");
  clock.advanceTo(Date.UTC(2026, 2, 10, 15, 0));
  assert.equal(runs.length, 1, "and runs normally again from there");
  scheduler.dispose();
});

test("a wake-up within the grace period still counts as on time", () => {
  const clock = createClock();
  const { scheduler, runs } = createScheduler(clock);
  scheduler.apply([{ spec: task("a"), cadence: { kind: "every-hours", hours: 1 } }]);
  // Woken 20s late by normal timer jitter: the run must still happen.
  clock.sleepTo(Date.UTC(2026, 2, 10, 1, 0) + 20_000);
  assert.equal(runs.length, 1);
  scheduler.dispose();
});

test("apply replaces the task list and re-arms around the earliest task", () => {
  const clock = createClock();
  const { scheduler } = createScheduler(clock);
  scheduler.apply([{ spec: task("a"), cadence: { kind: "every-hours", hours: 4 } }]);
  const first = scheduler.nextWakeAt();
  scheduler.apply([{ spec: task("b"), cadence: { kind: "every-hours", hours: 1 } }]);
  const second = scheduler.nextWakeAt();
  assert.ok(second !== null && first !== null && second < first, "the earlier task takes over the timer");
  assert.equal(clock.pending(), 1, "applying never leaves the old timer behind");
  scheduler.dispose();
});

test("an empty task list arms nothing", () => {
  const clock = createClock();
  const { scheduler } = createScheduler(clock);
  scheduler.apply([]);
  assert.equal(scheduler.nextWakeAt(), null);
  assert.equal(clock.pending(), 0);
  scheduler.dispose();
});

test("apply rejects an invalid cadence instead of arming a broken timer", () => {
  const clock = createClock();
  const { scheduler } = createScheduler(clock);
  assert.throws(() => scheduler.apply([{ spec: task("a"), cadence: { kind: "every-hours", hours: 0 } }]), RangeError);
  scheduler.dispose();
});

test("a rejecting run is reported and does not break the chain", async () => {
  const clock = createClock();
  const { scheduler, errors } = createScheduler(clock, async () => {
    throw new Error("boom");
  });
  scheduler.apply([{ spec: task("a"), cadence: { kind: "every-hours", hours: 1 } }]);
  clock.advanceTo(Date.UTC(2026, 2, 10, 1, 0));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errors.length, 1);
  assert.equal(clock.pending(), 1, "the next wake is still armed");
  scheduler.dispose();
});

test("dispose clears the timer and stops all future runs", () => {
  const clock = createClock();
  const { scheduler, runs } = createScheduler(clock);
  scheduler.apply([{ spec: task("a"), cadence: { kind: "every-hours", hours: 1 } }]);
  scheduler.dispose();
  assert.equal(clock.pending(), 0);
  clock.advanceTo(Date.UTC(2026, 2, 10, 5, 0));
  assert.deepEqual(runs, []);
});
