import {
  publishesUniqueCount,
  type PublicSubjectStats,
  type StatsRangeDays,
} from "./subject-stats";

/** A raw window cardinality, before the privacy gate decides whether it may be published. */
export interface RawUniqueWindow {
  days: StatsRangeDays;
  readers: number | null;
  previousReaders: number | null;
}

const MS_PER_DAY = 86_400_000;

/**
 * Applies the double gate to each window tile: a window publishes its unique count only if the
 * subject was also read 25 times over those days, and the comparison window is judged on its own
 * days so a quiet earlier period withholds the trend rather than inventing one.
 *
 * A union cannot cross a salt epoch, so each window is cut at 1 January and `coversDays` reports
 * the span that survived. The comparison is dropped while the previous window would reach past
 * the epoch, since a full span against a cut-short one renders a decline out of flat traffic.
 */
export function gateUniqueWindows(
  windows: RawUniqueWindow[],
  /** The complete series ending at `windowEnd`; the window offsets index from its end. */
  daily: PublicSubjectStats["daily"],
  windowEnd: string,
): PublicSubjectStats["uniqueWindows"] {
  const asOf = new Date(`${windowEnd}T00:00:00Z`);
  const daysIntoYear =
    Math.floor((asOf.getTime() - Date.UTC(asOf.getUTCFullYear(), 0, 1)) / MS_PER_DAY) + 1;

  // The reads a count is judged against have to cover the same days and no more, otherwise
  // December's traffic would vouch for a January count.
  const readsOver = (endsAgo: number, days: number): number => {
    // The span is always positive: the current window ends at `windowEnd`, which is at least day 1
    // of the year, and the previous one is only asked for behind the `spansEpochStart`
    // short-circuit, which means the year is already at least twice the window long.
    const span = Math.min(days, daysIntoYear - endsAgo);
    const end = daily.length - endsAgo;
    return daily.slice(end - span, end).reduce((sum, day) => sum + day.reads, 0);
  };

  return windows.map((window) => {
    const spansEpochStart = window.days * 2 > daysIntoYear;
    return {
      days: window.days,
      coversDays: Math.min(window.days, daysIntoYear),
      readers: publishesUniqueCount(window.readers, readsOver(0, window.days))
        ? window.readers
        : null,
      previousReaders:
        !spansEpochStart &&
        publishesUniqueCount(window.previousReaders, readsOver(window.days, window.days))
          ? window.previousReaders
          : null,
    };
  });
}
