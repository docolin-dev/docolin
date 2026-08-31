import { describe, expect, it } from "bun:test";
import {
  CHART_SERIES_BASE_COUNT,
  chartSeriesColor,
  chartSeriesColorsForKeys,
} from "./chart-colors.ts";

describe("chartSeriesColor", () => {
  it("uses every validated base color before deriving a tonal variant", () => {
    expect(
      Array.from({ length: CHART_SERIES_BASE_COUNT }, (_, index) => chartSeriesColor(index)),
    ).toEqual([
      "var(--chart-series-1)",
      "var(--chart-series-2)",
      "var(--chart-series-3)",
      "var(--chart-series-4)",
      "var(--chart-series-5)",
      "var(--chart-series-6)",
      "var(--chart-series-7)",
      "var(--chart-series-8)",
    ]);
  });

  it("derives deterministic colors instead of cycling after eight series", () => {
    const ninth = chartSeriesColor(8);
    expect(ninth).toBe(
      "color-mix(in oklch, var(--chart-series-1) 84.746%, var(--chart-series-mix))",
    );
    expect(ninth).toBe(chartSeriesColor(8));
    expect(ninth).not.toBe(chartSeriesColor(0));
    expect(chartSeriesColor(16)).not.toBe(ninth);
  });

  it("normalizes invalid indexes to the first color", () => {
    expect(chartSeriesColor(-4)).toBe("var(--chart-series-1)");
    expect(chartSeriesColor(Number.NaN)).toBe("var(--chart-series-1)");
  });

  it("keeps entity colors stable when display order changes", () => {
    const first = chartSeriesColorsForKeys(["docs.example.com", "search.example.com"]);
    const reordered = chartSeriesColorsForKeys(["search.example.com", "docs.example.com"]);
    expect(first).toEqual(reordered);
    expect(new Set(first.values()).size).toBe(2);
  });
});
