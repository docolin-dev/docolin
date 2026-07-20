import { describe, expect, test } from "bun:test";
import { STATS_HISTORY_DAYS } from "./stats-series";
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
});
