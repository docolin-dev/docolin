import { describe, expect, it } from "bun:test";
import {
  completeDailyStatsSeries,
  completeDailyVersionSeries,
  completeDailyVersionUniqueSeries,
  STATS_HISTORY_DAYS,
} from "./stats-series";

describe("completeDailyStatsSeries", () => {
  it("fills quiet UTC days and groups reader actions", () => {
    const series = completeDailyStatsSeries(
      [
        { day: "2026-07-10", metric: "read", n: 4 },
        { day: "2026-07-10", metric: "code_copy", n: 2 },
        { day: "2026-07-10", metric: "markdown_copy", n: 3 },
        { day: "2026-07-11", metric: "mcp_fetch", n: 7 },
      ],
      new Date("2026-07-11T12:00:00Z"),
      [{ day: "2026-07-10", readers: 3 }],
    );

    expect(series).toHaveLength(STATS_HISTORY_DAYS);
    expect(series.at(-2)).toEqual({
      day: "2026-07-10",
      reads: 4,
      aiFetches: 0,
      pageRequests: 0,
      actions: 5,
      uniqueReaders: 3,
    });
    expect(series.at(-1)).toEqual({
      day: "2026-07-11",
      reads: 0,
      aiFetches: 7,
      pageRequests: 0,
      actions: 0,
      uniqueReaders: null,
    });
  });

  it("ignores rows outside the published history window", () => {
    const series = completeDailyStatsSeries(
      [{ day: "2020-01-01", metric: "read", n: 99 }],
      new Date("2026-07-11T12:00:00Z"),
    );
    expect(series.reduce((sum, day) => sum + day.reads, 0)).toBe(0);
  });
});

describe("completeDailyVersionSeries", () => {
  it("publishes complete version splits when every nonzero count clears the privacy floor", () => {
    const daily = completeDailyStatsSeries(
      [
        { day: "2026-07-10", metric: "page_request", n: 60 },
        { day: "2026-07-11", metric: "page_request", n: 40 },
      ],
      new Date("2026-07-11T12:00:00Z"),
    );
    const series = completeDailyVersionSeries(
      [
        { day: "2026-07-10", bucket: "version-1", n: 25 },
        { day: "2026-07-10", bucket: "version-2", n: 35 },
        { day: "2026-07-11", bucket: "version-2", n: 40 },
      ],
      daily,
      "pageRequests",
    );

    expect(series.at(-2)).toEqual({
      day: "2026-07-10",
      versions: [
        { versionId: "version-1", n: 25 },
        { versionId: "version-2", n: 35 },
      ],
    });
    expect(series.at(-1)).toEqual({
      day: "2026-07-11",
      versions: [{ versionId: "version-2", n: 40 }],
    });
  });

  it("withholds the whole time bucket instead of exposing a partial stack", () => {
    const daily = completeDailyStatsSeries(
      [
        { day: "2026-07-10", metric: "page_request", n: 60 },
        { day: "2026-07-11", metric: "page_request", n: 40 },
      ],
      new Date("2026-07-11T12:00:00Z"),
    );
    const series = completeDailyVersionSeries(
      [
        { day: "2026-07-10", bucket: "version-1", n: 20 },
        { day: "2026-07-10", bucket: "version-2", n: 40 },
        { day: "2026-07-11", bucket: "version-2", n: 35 },
      ],
      daily,
      "pageRequests",
    );

    expect(series.at(-2)).toEqual({ day: "2026-07-10", versions: null });
    expect(series.at(-1)).toEqual({ day: "2026-07-11", versions: null });
  });

  it("keeps zero-request days as complete zero buckets", () => {
    const daily = completeDailyStatsSeries([], new Date("2026-07-11T12:00:00Z"));
    const series = completeDailyVersionSeries([], daily, "pageRequests");

    expect(series.at(-1)).toEqual({ day: "2026-07-11", versions: [] });
  });

  it("combines action event rows for the same version before checking the total", () => {
    const daily = completeDailyStatsSeries(
      [
        { day: "2026-07-11", metric: "code_copy", n: 25 },
        { day: "2026-07-11", metric: "markdown_copy", n: 30 },
      ],
      new Date("2026-07-11T12:00:00Z"),
    );
    const series = completeDailyVersionSeries(
      [
        { day: "2026-07-11", bucket: "version-1", n: 25 },
        { day: "2026-07-11", bucket: "version-1", n: 30 },
      ],
      daily,
      "actions",
    );

    expect(series.at(-1)).toEqual({
      day: "2026-07-11",
      versions: [{ versionId: "version-1", n: 55 }],
    });
  });
});

describe("completeDailyVersionUniqueSeries", () => {
  it("publishes privacy-safe overlapping estimates without requiring an additive total", () => {
    const daily = completeDailyStatsSeries([], new Date("2026-07-11T12:00:00Z"), [
      { day: "2026-07-11", readers: 40 },
    ]);
    const series = completeDailyVersionUniqueSeries(
      [
        { day: "2026-07-11", versionId: "version-1", readers: 30 },
        { day: "2026-07-11", versionId: "version-2", readers: 25 },
      ],
      daily,
    );

    expect(series.at(-1)).toEqual({
      day: "2026-07-11",
      versions: [
        { versionId: "version-1", n: 30 },
        { versionId: "version-2", n: 25 },
      ],
    });
  });

  it("withholds every version when one estimate misses the privacy floor", () => {
    const daily = completeDailyStatsSeries([], new Date("2026-07-11T12:00:00Z"), [
      { day: "2026-07-11", readers: 35 },
    ]);
    const series = completeDailyVersionUniqueSeries(
      [
        { day: "2026-07-11", versionId: "version-1", readers: 25 },
        { day: "2026-07-11", versionId: "version-2", readers: 10 },
      ],
      daily,
    );

    expect(series.at(-1)).toEqual({ day: "2026-07-11", versions: null });
  });
});
