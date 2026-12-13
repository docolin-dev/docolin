import { expect, test } from "bun:test";
import {
  activity,
  activitySeries,
  chartState,
  versionChartState,
  versionPoints,
  shortenedReaderStart,
} from "./activity";
import type { PublicSubjectStats } from "./types";

test("filtering versions distinguishes withheld days from a measured zero", () => {
  const measured = { day: "2026-06-01", versions: [{ versionId: "a", n: 25 }] };
  const withheld = { day: "2026-06-02", versions: null };
  expect(versionChartState([measured, withheld], [])).toBe("none");
  expect(versionChartState([measured, withheld], ["a"])).toBe("plot");
  expect(versionChartState([measured, withheld], ["b"])).toBe("unavailable");
  expect(versionChartState([measured], ["b"])).toBe("empty");
});

test("compare only complete periods, preserve observed zeros and isolate partial metrics", () => {
  const dailySeries = Array.from({ length: 90 }, (_, i) => ({
    day: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
    reads: i < 83 ? 10 : 15,
    actions: 0,
    aiFetches: 0,
    degradedClasses: i === 84 ? ["mcp"] : [],
  }));
  const stats = { dailySeries, asOfDay: dailySeries.at(-1)?.day } as unknown as PublicSubjectStats;
  expect(activity(stats, 7, "reads")).toEqual({ value: 105, incomplete: false, change: 0.5 });
  expect(activity(stats, 7, "aiFetches")).toEqual({ value: 0, incomplete: true });
  expect(activity(stats, 90, "reads").change).toBeUndefined();
  stats.dailySeries[86].reads = null;
  expect(activity(stats, 7, "reads")).toEqual({ value: 90, incomplete: true });
  for (const day of stats.dailySeries) day.reads = null;
  expect(activity(stats, 7, "reads").value).toBeNull();
});

test("all tiles and points stop on the last published date even when the next days are pending", () => {
  const dailySeries = Array.from({ length: 90 }, (_, i) => ({
    day: new Date(Date.UTC(2026, 9, i + 1)).toISOString().slice(0, 10),
    reads: i >= 88 ? null : i === 81 ? 15 : 1,
    uniqueReaders: i >= 88 ? null : 25,
    degradedClasses: [],
  }));
  const stats = { dailySeries, asOfDay: dailySeries[87].day } as unknown as PublicSubjectStats;
  for (const width of [7, 30, 90] as const) {
    for (const signal of ["reads", "uniqueReaders"] as const) {
      const points = activitySeries(stats, width, signal);
      expect(points.at(-1)?.day).toBe(dailySeries[87].day);
      expect(points.length).toBe(Math.min(width, 88));
    }
  }
  expect(activity(stats, 7, "reads")).toEqual({ value: 21, incomplete: false, change: 2 });
  expect(activity(stats, 90, "reads")).toEqual({ value: 102, incomplete: true });
});
test("only fully observed zeros mean no activity", () => {
  const zero = { day: "2026-06-12", value: 0, partial: false, withheld: false };
  const gap = { ...zero, value: null };
  expect(chartState([zero], 1)).toBe("empty");
  expect(chartState([zero], 7)).toBe("incomplete");
  expect(chartState([gap], 1)).toBe("incomplete");
  expect(chartState([gap, zero], 2)).toBe("incomplete");
  expect(chartState([{ ...zero, partial: true }], 1)).toBe("incomplete");
  expect(chartState([{ ...gap, withheld: true }], 1)).toBe("withheld");
  expect(chartState([gap, { ...zero, value: 30 }], 2)).toBe("plot");
});

test("version bars and lines retain measured zeroes and indicate withheld days", () => {
  const values = [0, 25, 0, 35, null, 25, 0];
  for (const unavailable of [0, null]) {
    const points = values.map((n, i) => ({
      day: String(i),
      value: n ?? unavailable,
      available: n !== null,
    }));
    const series = versionPoints(points, "value");
    expect(series.map((p) => (p.available ? p.value : null))).toEqual(values);
    expect(series[4].value).toBe(unavailable);
  }
});
test("reader totals use actual coverage at launch, year boundaries and retention cutoffs", () => {
  for (const [days, start] of [
    [4, "2026-01-07"],
    [10, "2026-01-01"],
    [1, "2026-01-10"],
    [30, null],
  ] as const) {
    const stats = {
      asOfDay: "2026-01-10",
      uniques: {
        windows: {
          30: { status: "published", clampedToYearStart: true, effectiveWindowDays: days },
        },
      },
    } as unknown as PublicSubjectStats;
    expect(shortenedReaderStart(stats, 30)?.toISOString().slice(0, 10) ?? null).toBe(start);
  }
});
