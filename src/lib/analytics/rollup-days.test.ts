import { describe, expect, test } from "bun:test";
import {
  addUtcDays,
  cc0ExportDay,
  completedUtcDay,
  exportDaysDue,
  lagDays,
  oldestReadableDay,
  rollupDays,
  settledThroughDay,
  WAE_RETENTION_DAYS,
} from "./rollup-days";

describe("rollup day planning", () => {
  const now = new Date("2026-07-10T12:00:00Z");

  test("the oldest readable day is readable in full, whatever hour the run starts", () => {
    // Asserted as the property rather than as a date, because the date is what a wrong formula
    // agrees with. A day is readable only while its own oldest hour is inside the window, and a
    // run can start at 23:59, so the edge day must survive that hour too. At the tighter bound WAE
    // answers with the later part of the day and the rollup stores a truncated day as fact.
    for (const hour of ["T00:00:00Z", "T12:00:00Z", "T23:59:59Z"]) {
      const at = new Date(`2026-07-10${hour}`);
      const edge = Date.parse(`${oldestReadableDay(at)}T00:00:00Z`);
      const ageDays = (at.getTime() - edge) / 86_400_000;
      expect(ageDays).toBeLessThanOrEqual(WAE_RETENTION_DAYS);
    }
  });

  test("a cursor inside the window is not abandoned", () => {
    // The boundary the caller compares against: the edge day itself is still readable, so a run
    // sitting on the day before it must roll it rather than declare it lost.
    const cursor = addUtcDays(oldestReadableDay(now), -1);
    expect(rollupDays(now, cursor).pending[0]).toBe(oldestReadableDay(now));
  });

  test("never includes the current UTC day", () => {
    expect(completedUtcDay(now)).toBe("2026-07-09");
    // Nothing is stored before the first successful run, so the late window has never been rolled
    // either and both days are pending.
    expect(rollupDays(now, null)).toEqual({
      pending: ["2026-07-08", "2026-07-09"],
      lateArrivals: [],
    });
  });

  test("fills an outage oldest-first while still re-reading the last two days", () => {
    expect(rollupDays(now, "2026-07-01", 3)).toEqual({
      pending: ["2026-07-02", "2026-07-03", "2026-07-04"],
      lateArrivals: ["2026-07-08", "2026-07-09"],
    });
  });

  test("does not re-read a day it is about to roll for the first time", () => {
    expect(rollupDays(now, "2026-07-07", 5)).toEqual({
      pending: ["2026-07-08", "2026-07-09"],
      lateArrivals: [],
    });
  });

  test("keeps each job in chronological order", () => {
    // A cursor one day behind is the state after every UTC midnight. Returning one list put the
    // older late day after the newer pending one, and the caller then charged a retry against a
    // day that was already stored and eventually logged it as permanently missing.
    const oneDayBehind = rollupDays(now, "2026-07-08");
    expect(oneDayBehind).toEqual({ pending: ["2026-07-09"], lateArrivals: ["2026-07-08"] });
    for (const days of [oneDayBehind.pending, oneDayBehind.lateArrivals]) {
      expect(days).toEqual([...days].sort());
    }
  });

  test("measures completed-day lag", () => {
    expect(lagDays(now, "2026-07-01")).toBe(8);
    expect(lagDays(now, "2026-07-09")).toBe(0);
    // A rollup that has never succeeded is maximally behind, not zero behind. Reporting zero
    // here made the one failure that loses everything, a rollup that never worked at all, look
    // exactly like a healthy one.
    expect(lagDays(now, null)).toBe(WAE_RETENTION_DAYS);
  });

  test("never exports a day the rollup will still rewrite", () => {
    // The property, not the date. A day inside the late-arrival window would be published while
    // later runs are still changing the counters behind it: the archive and the site would
    // disagree about it every hour, which is not what a reissue is for, and nothing would
    // fail. Asserted across hours and month boundaries because a run starts at any hour.
    for (const day of ["2026-07-10", "2026-01-01", "2026-03-01", "2026-12-31"]) {
      for (const hour of ["T00:00:00Z", "T12:00:00Z", "T23:59:59Z"]) {
        const at = new Date(`${day}${hour}`);
        const exported = cc0ExportDay(at);
        // A healthy cursor, so `rollupDays` returns exactly the late-arrival window.
        expect(rollupDays(at, completedUtcDay(at)).lateArrivals).not.toContain(exported);
        expect(exported <= settledThroughDay(completedUtcDay(at))).toBe(true);
      }
    }
  });

  test("a day is settled once it leaves the late-arrival window", () => {
    expect(settledThroughDay("2026-07-09")).toBe("2026-07-07");
    // The two facts are one number: whatever the rollup still re-reads is what a reader is not
    // shown yet.
    expect(rollupDays(now, "2026-07-09").lateArrivals).not.toContain(
      settledThroughDay(completedUtcDay(now)),
    );
  });
});

describe("exportDaysDue", () => {
  test("never offers a day the rollup has not reached", () => {
    // The gate the old code got wrong. It compared the rollup cursor against the clock's day and
    // read "cursor is not behind" as "this day is ready", which are different questions.
    const due = exportDaysDue("2026-07-04", "2026-07-01", "2026-07-08", "2026-07-06", 5);

    expect(due.days).toEqual(["2026-07-05", "2026-07-06"]);
    expect(due.waitingForRollup).toBe(true);
  });

  test("on the first deploy it starts at the rollup's own first day, not three days back", () => {
    // THE first-deploy bug, pinned. The first rollup adopts only the late-arrival window, so its
    // cursor jumps to D-1 while the export's clock day is D-3, a day nothing ever rolled. The old
    // guard passed and published it as a day with no traffic, permanently, at an immutable URL.
    const due = exportDaysDue(null, "2026-07-08", "2026-07-07", "2026-07-09", 5);

    expect(due.days).toEqual([]);
    expect(due.waitingForRollup).toBe(false);
  });

  test("catches up across a gap instead of losing the days in it", () => {
    // A rollup down for a whole UTC day used to lose that day for good: the clock moved on and
    // nothing revisited it. The cursor makes the gap a backlog rather than a hole.
    const due = exportDaysDue("2026-07-01", "2026-06-01", "2026-07-05", "2026-07-09", 5);

    expect(due.days).toEqual(["2026-07-02", "2026-07-03", "2026-07-04", "2026-07-05"]);
    expect(due.waitingForRollup).toBe(false);
  });

  test("bounds one tick's catch-up, and the next tick resumes where it stopped", () => {
    // A long backlog must not try to publish a year inside one invocation. Two ticks, asserted in
    // sequence, because a bound that never resumed would look identical on the first tick alone.
    const first = exportDaysDue("2026-07-01", "2026-06-01", "2026-07-20", "2026-07-20", 3);
    expect(first.days).toEqual(["2026-07-02", "2026-07-03", "2026-07-04"]);
    expect(first.waitingForRollup).toBe(false);

    const second = exportDaysDue(
      first.days.at(-1) ?? null,
      "2026-06-01",
      "2026-07-20",
      "2026-07-20",
      3,
    );
    expect(second.days).toEqual(["2026-07-05", "2026-07-06", "2026-07-07"]);
  });

  test("waits while either the floor or the cursor is missing", () => {
    // Before the rollup has finished one day there is no floor to publish from, and an empty day
    // would mean nothing. Both halves, because either alone leaves the other unexercised.
    expect(exportDaysDue(null, null, "2026-07-07", "2026-07-09", 5)).toEqual({
      days: [],
      waitingForRollup: true,
    });
    expect(exportDaysDue(null, "2026-07-01", "2026-07-07", null, 5)).toEqual({
      days: [],
      waitingForRollup: true,
    });
  });

  test("offers nothing once it has caught up", () => {
    // The steady state, every tick for the rest of the day. It must not read as waiting, or the
    // health signal would log an error hourly forever.
    const due = exportDaysDue("2026-07-07", "2026-06-01", "2026-07-07", "2026-07-09", 5);

    expect(due.days).toEqual([]);
    expect(due.waitingForRollup).toBe(false);
  });
});
