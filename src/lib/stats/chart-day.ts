// Shared helpers for the day-axis charts. Pure: no DOM and no i18n import (the caller passes its
// locale), so this is safe to import anywhere.

/** A locale-aware UTC "MMM D" formatter for chart day labels. */
export function chartDayFormatter(locale: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
}

/** Formats an ISO day (yyyy-mm-dd) with the given formatter; empty or missing days render blank. */
export function formatChartDay(day: string | undefined, formatter: Intl.DateTimeFormat): string {
  return day === undefined || day.length === 0
    ? ""
    : formatter.format(new Date(`${day}T00:00:00Z`));
}

/** Bar width that fills the plot without exceeding a comfortable maximum, from the measured plot
 *  width and the number of bars. The 40px allows for the y-axis gutter. */
export function chartBarWidth(width: number, count: number): number {
  return Math.max(2, Math.min(24, ((width - 40) / Math.max(1, count)) * 0.72));
}

/** The first, middle, and last day of a series, for the three under-plot axis labels. */
export function chartAxisDays(days: readonly string[]): {
  first: string | undefined;
  middle: string | undefined;
  last: string | undefined;
} {
  return {
    first: days.at(0),
    middle: days.at(Math.floor(days.length / 2)),
    last: days.at(-1),
  };
}

/** Format the chart's actual UTC extent, including the year when it crosses January. */
export function formatStatsRange(
  first: string | undefined,
  last: string | undefined,
  locale: string,
): string | null {
  if (!first || !last) return null;
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).formatRange(new Date(first), new Date(last));
}

export function statsDate(day: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(day));
}
