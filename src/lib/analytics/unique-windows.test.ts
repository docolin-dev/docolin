import { describe, expect, test } from "bun:test";
import { STATS_HISTORY_DAYS } from "../server/analytics/stats-series";
import { BREAKDOWN_K, type PublicSubjectStats } from "./subject-stats";
import { gateUniqueWindows, type RawUniqueWindow } from "./unique-windows";

/** A daily series of `reads` per day, oldest first, as the read path produces it. */
function daily(readsPerDay: number): PublicSubjectStats["daily"] {
  return Array.from({ length: STATS_HISTORY_DAYS }, (_, index) => ({
    day: `day-${String(index)}`,
    reads: readsPerDay,
    pageRequests: 0,
    aiFetches: 0,
    actions: 0,
    uniqueReaders: null,
  }));
}

function windows(readers: number): RawUniqueWindow[] {
  return [
    { days: 7, readers, previousReaders: readers },
    { days: 30, readers, previousReaders: readers },
    { days: 90, readers, previousReaders: readers },
  ];
}

describe("gateUniqueWindows", () => {
  test("judges each window against its own days, not the newest ones", () => {
    // A uniform series cannot catch this: the current and previous windows read the same number
    // whatever offset the code uses. A subject busy now and quiet a fortnight ago must publish
    // this period's count and withhold the comparison, or the trend arrow is drawn against a
    // figure that never cleared its own read floor. Mid-June, so no window crosses 1 January.
    const busyRecently = daily(0).map((point, index, all) =>
      index >= all.length - 7 ? { ...point, reads: 100 } : point,
    );
    const gated = gateUniqueWindows(windows(100), busyRecently, "2027-06-15");
    const week = gated.find((window) => window.days === 7);

    expect(week?.readers).toBe(100);
    expect(week?.previousReaders).toBeNull();
  });

  test("reports the full span once the year is old enough", () => {
    const gated = gateUniqueWindows(windows(100), daily(50), "2027-06-15");

    expect(gated.map((w) => w.coversDays)).toEqual([7, 30, 90]);
    expect(gated.map((w) => w.readers)).toEqual([100, 100, 100]);
  });

  test("reports the days elapsed when the window would cross 1 January", () => {
    // 5 days into 2027, so every window holds the same 5 days of sketches and would otherwise
    // publish one figure under three different span labels.
    const gated = gateUniqueWindows(windows(100), daily(50), "2027-01-05");

    expect(gated.map((w) => w.coversDays)).toEqual([5, 5, 5]);
  });

  test("counts 1 January as one day, not zero", () => {
    expect(gateUniqueWindows(windows(100), daily(50), "2027-01-01")[0].coversDays).toBe(1);
  });

  test("handles a leap year", () => {
    // 2028-03-01 is day 61 in a leap year (31 + 29 + 1).
    const gated = gateUniqueWindows(windows(100), daily(50), "2028-03-01");

    expect(gated.map((w) => w.coversDays)).toEqual([7, 30, 61]);
  });

  test("31 December covers its whole window", () => {
    expect(gateUniqueWindows(windows(100), daily(50), "2027-12-31")[2].coversDays).toBe(90);
  });

  test("withholds a count the reads over the same days cannot vouch for", () => {
    // The union clears the floor, but those days carry too few reads. Judging it against the
    // unclamped series would let December's traffic vouch for a January count.
    const gated = gateUniqueWindows(windows(BREAKDOWN_K), daily(1), "2027-01-05");

    expect(gated.map((w) => w.readers)).toEqual([null, null, null]);
  });

  test("drops the comparison while the previous window would cross the epoch", () => {
    // 100 days in, the 90-day window is whole but its predecessor reaches back into last year.
    const gated = gateUniqueWindows(windows(100), daily(50), "2027-04-10");

    expect(gated.find((w) => w.days === 7)?.previousReaders).toBe(100);
    expect(gated.find((w) => w.days === 90)?.previousReaders).toBeNull();
  });

  test("publishes the comparison on the first day the previous window fits, and not the day before", () => {
    // The exact boundary, because loosening it by ONE day is the whole failure: the previous
    // window would then reach a day before 1 January and `previousReaders` becomes a union across
    // a salt epoch, which counts every returning reader twice with no error and no symptom. Day
    // 180 of a non-leap year is the first on which two 90-day windows fit inside it.
    const dayBefore = gateUniqueWindows(windows(100), daily(50), "2027-06-28");
    const firstDay = gateUniqueWindows(windows(100), daily(50), "2027-06-29");

    expect(dayBefore.find((w) => w.days === 90)?.previousReaders).toBeNull();
    expect(firstDay.find((w) => w.days === 90)?.previousReaders).toBe(100);
  });
});
