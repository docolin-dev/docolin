import { describe, expect, test } from "bun:test";
import {
  chartAxisDays,
  chartBarWidth,
  chartDayFormatter,
  formatChartDay,
  formatStatsRange,
  statsDate,
} from "./chart-day";

describe("chartBarWidth", () => {
  test("stays visible before the container has been measured", () => {
    // Every chart renders once at width 0, because the plot is measured by binding to the element
    // that the first render creates. Below the 40px gutter the arithmetic goes negative, so
    // without the floor the first frame draws bars of zero or negative width.
    expect(chartBarWidth(0, 30)).toBe(2);
    expect(chartBarWidth(40, 30)).toBe(2);
  });

  test("caps at a comfortable width when there are few bars", () => {
    expect(chartBarWidth(2000, 1)).toBe(24);
  });

  test("divides the plot between the bars in between", () => {
    // (340 - 40 gutter) / 10 bars, at 72% so the bars carry a gap.
    expect(chartBarWidth(340, 10)).toBeCloseTo(21.6);
    expect(chartBarWidth(240, 10)).toBeCloseTo(14.4);
  });

  test("a series of no days does not divide by zero", () => {
    expect(chartBarWidth(400, 0)).toBe(24);
  });
});

describe("formatChartDay", () => {
  test("renders nothing for a missing or empty day", () => {
    // The axis asks for the first, middle and last day of a series that may be empty, so all three
    // are routinely undefined. Formatting those would put "Invalid Date" under the plot.
    const formatter = chartDayFormatter("en");
    expect(formatChartDay(undefined, formatter)).toBe("");
    expect(formatChartDay("", formatter)).toBe("");
  });

  test("labels the stored day in UTC whatever zone the reader is in", () => {
    // Both zones are asked, because the two ways to get this wrong move the label in OPPOSITE
    // directions: dropping the formatter's `timeZone` loses a day west of UTC, and parsing the day
    // as local time loses one east of it. A single zone catches one and passes the other.
    //
    // Asserting that the formatter resolves to UTC would prove nothing at all: `bun test` pins the
    // process to UTC regardless of the machine, so that holds whether or not the code asks for it.
    // The label names the key the rollup stored, so either mistake puts the axis a day out of step
    // with the data plotted under it.
    const original = process.env.TZ;
    try {
      for (const zone of ["America/Los_Angeles", "Asia/Tokyo"]) {
        process.env.TZ = zone;
        expect(statsDate("2026-07-09", "en")).toBe("Jul 9, 2026");
        const range = formatStatsRange("2025-12-31", "2026-01-01", "en") ?? "";
        const first = "Dec 31, 2025";
        expect(range.startsWith(first)).toBe(true);
        expect(range.indexOf("Jan 1, 2026")).toBeGreaterThan(first.length);
        expect([zone, formatChartDay("2026-07-09", chartDayFormatter("en"))]).toEqual([
          zone,
          "Jul 9",
        ]);
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });
});

test("range labels collapse a single day and omit incomplete bounds", () => {
  expect(formatStatsRange("2026-07-09", "2026-07-09", "fr")).toBe(statsDate("2026-07-09", "fr"));
  expect(formatStatsRange(undefined, "2026-07-09", "en")).toBeNull();
  expect(formatStatsRange("2026-07-09", undefined, "en")).toBeNull();
});

describe("chartAxisDays", () => {
  test("an empty series yields three blanks rather than throwing", () => {
    expect(chartAxisDays([])).toEqual({ first: undefined, middle: undefined, last: undefined });
  });

  test("picks the ends and the midpoint", () => {
    expect(chartAxisDays(["a", "b", "c"])).toEqual({ first: "a", middle: "b", last: "c" });
  });
});
