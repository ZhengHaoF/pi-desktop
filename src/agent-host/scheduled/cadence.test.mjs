import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { importTestBundle } from "#test-bundle";

const { assertCadence, nextRunAt } = await importTestBundle("scheduled-cadence", {
  packages: "external",
  entryPoints: [path.join(import.meta.dirname, "cadence.ts")],
});

// Every fixture builds its dates with the local-time constructor, so the
// assertions hold in any timezone: the cadence is wall-clock by design.
const at = (year, month, day, hour, minute) => new Date(year, month - 1, day, hour, minute, 0, 0).getTime();

test("a daily cadence fires later today, then tomorrow once today's time has passed", () => {
  const cadence = { kind: "daily", hour: 9, minute: 0 };
  assert.equal(nextRunAt(cadence, at(2026, 3, 10, 8, 0)), at(2026, 3, 10, 9, 0));
  assert.equal(nextRunAt(cadence, at(2026, 3, 10, 9, 0)), at(2026, 3, 11, 9, 0), "exactly-on-time rolls to tomorrow");
  assert.equal(nextRunAt(cadence, at(2026, 3, 10, 23, 30)), at(2026, 3, 11, 9, 0));
});

test("a daily cadence crosses month and year boundaries", () => {
  const cadence = { kind: "daily", hour: 7, minute: 30 };
  assert.equal(nextRunAt(cadence, at(2026, 12, 31, 8, 0)), at(2027, 1, 1, 7, 30));
});

test("a weekly cadence lands on the requested weekday", () => {
  const cadence = { kind: "weekly", weekday: 1, hour: 10, minute: 0 }; // Monday
  // 2026-03-10 is a Tuesday.
  const tuesday = at(2026, 3, 10, 12, 0);
  const next = nextRunAt(cadence, tuesday);
  assert.equal(new Date(next).getDay(), 1);
  assert.equal(next, at(2026, 3, 16, 10, 0), "the following Monday");
});

test("a weekly cadence fires today when the weekday and time are still ahead", () => {
  const cadence = { kind: "weekly", weekday: 2, hour: 18, minute: 0 }; // Tuesday
  assert.equal(nextRunAt(cadence, at(2026, 3, 10, 9, 0)), at(2026, 3, 10, 18, 0));
});

test("an hourly interval is anchored to the epoch so its phase survives restarts", () => {
  const cadence = { kind: "every-hours", hours: 2 };
  const from = at(2026, 3, 10, 9, 15);
  const next = nextRunAt(cadence, from);
  assert.ok(next > from);
  // Aligned to a whole 2h boundary, and stable regardless of when we ask.
  assert.equal(next % (2 * 3_600_000), 0);
  assert.equal(nextRunAt(cadence, next), next + 2 * 3_600_000);
});

test("every cadence returns an instant strictly after the reference", () => {
  const cases = [
    { kind: "daily", hour: 0, minute: 0 },
    { kind: "weekly", weekday: 0, hour: 0, minute: 0 },
    { kind: "every-hours", hours: 1 },
  ];
  for (const cadence of cases) {
    for (const from of [at(2026, 1, 1, 0, 0), at(2026, 6, 15, 12, 34), at(2027, 2, 28, 23, 59)]) {
      assert.ok(nextRunAt(cadence, from) > from, `${cadence.kind} must advance`);
    }
  }
});

test("invalid cadences are rejected at the write boundary instead of arming a bad timer", () => {
  assert.throws(() => assertCadence({ kind: "daily", hour: 24, minute: 0 }), RangeError);
  assert.throws(() => assertCadence({ kind: "daily", hour: 9, minute: 60 }), RangeError);
  assert.throws(() => assertCadence({ kind: "weekly", weekday: 7, hour: 9, minute: 0 }), RangeError);
  assert.throws(() => assertCadence({ kind: "every-hours", hours: 0 }), RangeError);
  assert.throws(() => assertCadence({ kind: "every-hours", hours: 1.5 }), RangeError);
  assert.throws(() => nextRunAt({ kind: "daily", hour: Number.NaN, minute: 0 }, 0), RangeError);
  assert.doesNotThrow(() => assertCadence({ kind: "daily", hour: 23, minute: 59 }));
});
