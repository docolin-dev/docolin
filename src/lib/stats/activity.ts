import { partial } from "./degradation";
import type { DailyPoint, PublicSubjectStats, DailyVersionStats } from "./types";

export const STATS_RANGE_DAYS = [7, 30, 90] as const;
export type StatsRangeDays = (typeof STATS_RANGE_DAYS)[number];
export const signals = ["uniqueReaders", "reads", "pageViews", "aiFetches", "actions"] as const;
export type Signal = (typeof signals)[number];
export interface ActivityPoint {
  day: string;
  value: number | null;
  partial: boolean;
  withheld: boolean;
}

// Keep pending days in the API, but anchor every comparison to the same published day.
function publishedDays(stats: PublicSubjectStats): DailyPoint[] {
  const end = stats.asOfDay;
  return end === null ? [] : stats.dailySeries.filter((day) => day.day <= end);
}

export function chartState(
  points: ActivityPoint[],
  width: number,
): "plot" | "incomplete" | "withheld" | "empty" {
  if (points.some((p) => p.value !== null && p.value > 0)) return "plot";
  if (points.length < width || points.some((p) => p.partial || (p.value === null && !p.withheld)))
    return "incomplete";
  return points.some((p) => p.withheld) ? "withheld" : "empty";
}

export function hasVersionActivity(series: readonly DailyVersionStats[]): boolean {
  return series.some((point) => point.versions?.some((version) => version.n > 0) === true);
}

export function versionChartState(
  series: readonly DailyVersionStats[],
  selectedIds: readonly string[],
): "plot" | "none" | "unavailable" | "empty" {
  if (!selectedIds.length) return "none";
  const selected = new Set(selectedIds);
  let complete = true;
  for (const point of series) {
    if (point.versions === null) complete = false;
    else if (point.versions.some((v) => selected.has(v.versionId) && v.n > 0)) return "plot";
  }
  return complete ? "empty" : "unavailable";
}

export type VersionChartPoint = Record<string, string | number | boolean | null> & {
  day: string;
  available: boolean;
};

export interface VersionSeriesPoint {
  day: string;
  value: number | null;
  available: boolean;
}

// Both plots need every day for band tooltips. Only withheld line points
// break the path. Stacked bars use zero height plus the availability flag.
export function versionPoints(points: VersionChartPoint[], key: string): VersionSeriesPoint[] {
  return points.map((point) => {
    const value = point[key];
    return {
      day: point.day,
      available: point.available,
      value: typeof value === "number" ? value : null,
    };
  });
}

export function shortenedReaderStart(
  stats: PublicSubjectStats,
  range: StatsRangeDays,
): Date | null {
  const estimate = stats.uniques.windows[range];
  if (!stats.asOfDay || estimate.status !== "published") return null;
  const days = estimate.effectiveWindowDays;
  if (!days || days >= range) return null;
  return new Date(Date.parse(stats.asOfDay) - (days - 1) * 86400000);
}

export function versionActivity(
  stats: PublicSubjectStats,
  range: StatsRangeDays,
  signal: Signal,
): DailyVersionStats[] {
  const end = stats.asOfDay;
  if (signal === "uniqueReaders" || !stats.dailyVersions || !end) return [];
  return stats.dailyVersions[signal].filter((d) => d.day <= end).slice(-range);
}

export function activitySeries(
  stats: PublicSubjectStats,
  range: StatsRangeDays,
  signal: Signal,
): ActivityPoint[] {
  const field =
    signal === "uniqueReaders" ? "readers" : signal === "aiFetches" ? "mcp" : "headlines";
  return publishedDays(stats)
    .slice(-range)
    .map((day) => ({
      day: day.day,
      value: day[signal],
      partial: partial(day.degradedClasses, field),
      withheld:
        signal === "uniqueReaders" && day.coverage === "settled" && day.uniqueReaders === null,
    }));
}

export function activity(
  stats: PublicSubjectStats,
  range: StatsRangeDays,
  signal: Signal,
): {
  value: number | null;
  incomplete: boolean;
  change?: number | null;
} {
  if (signal === "uniqueReaders") {
    const estimate = stats.uniques.windows[range];
    return estimate.status === "published"
      ? { value: estimate.count, incomplete: estimate.incomplete }
      : { value: null, incomplete: false };
  }
  const metric = signal;
  function period(days: DailyPoint[]): { value: number | null; incomplete: boolean } {
    let value: number | null = null,
      incomplete = days.length < range;
    for (const day of days) {
      const n = day[metric];
      if (n !== null) value = (value ?? 0) + n;
      if (n === null || partial(day.degradedClasses, signal === "aiFetches" ? "mcp" : "headlines"))
        incomplete = true;
    }
    return { value, incomplete };
  }
  const days = publishedDays(stats),
    current = period(days.slice(-range)),
    previous = period(days.slice(-range * 2, -range));
  if (
    current.incomplete ||
    previous.incomplete ||
    current.value === null ||
    previous.value === null
  )
    return current;
  return {
    ...current,
    change:
      previous.value === 0
        ? current.value === 0
          ? 0
          : null
        : (current.value - previous.value) / previous.value,
  };
}
