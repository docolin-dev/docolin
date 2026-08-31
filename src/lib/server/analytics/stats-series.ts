import { isoDay } from "$lib/analytics/partition-util";
import { STATS_METRIC_EVENTS } from "$lib/analytics/events";
import {
  publishesVersionSplit,
  STATS_RANGE_DAYS,
  type PublicStatsMetric,
  type PublicSubjectStats,
} from "$lib/analytics/subject-stats";

/** Which tile each event counts towards, inverted from the one table that pairs them. */
const TILE_BY_EVENT = new Map<string, Exclude<PublicStatsMetric, "uniqueReaders">>(
  Object.entries(STATS_METRIC_EVENTS).flatMap(([tile, events]) =>
    events.map((event): [string, Exclude<PublicStatsMetric, "uniqueReaders">] => [
      event,
      tile as Exclude<PublicStatsMetric, "uniqueReaders">,
    ]),
  ),
);

/**
 * How much daily history a subject keeps on the read path.
 *
 * Twice the longest window, because every window is shown against the one before it: the series
 * is indexed positionally from its end, so a history shorter than that silently slices an empty
 * previous period. Nothing would fail. The comparison would read "new in this period" for every
 * subject, and the unique count for that window would be withheld as too quiet.
 */
export const STATS_HISTORY_DAYS = Math.max(...STATS_RANGE_DAYS) * 2;

/**
 * Builds a continuous UTC series ending at `windowEnd`, so charts show quiet days as zero instead
 * of bridging gaps. Not the published `asOfDay`, which is null before the rollup has ever run:
 * the series is built either way, and it is the page that decides whether to name a day.
 *
 * Anchored on the caller's settled day rather than on the clock. A day the rollup has not reached
 * has no rows, so anchoring on today would draw it as a day with no traffic: the windows index
 * this series positionally from its end, so those zeros shorten the current period against a
 * whole previous one and publish a decline that never happened.
 */
export function completeDailyStatsSeries(
  rows: { day: string; metric: string; n: number }[],
  windowEnd: string,
  uniqueRows: { day: string; readers: number }[] = [],
): PublicSubjectStats["daily"] {
  const byDay = new Map<string, PublicSubjectStats["daily"][number]>();
  const lastDay = Date.parse(`${windowEnd}T00:00:00Z`);
  for (let offset = STATS_HISTORY_DAYS - 1; offset >= 0; offset -= 1) {
    const day = isoDay(new Date(lastDay - offset * 86_400_000));
    byDay.set(day, {
      day,
      reads: 0,
      aiFetches: 0,
      pageRequests: 0,
      actions: 0,
      uniqueReaders: null,
    });
  }
  for (const row of rows) {
    const item = byDay.get(row.day);
    if (item === undefined) continue;
    const tile = TILE_BY_EVENT.get(row.metric);
    if (tile !== undefined) item[tile] += row.n;
  }
  for (const row of uniqueRows) {
    const item = byDay.get(row.day);
    if (item !== undefined) item.uniqueReaders = row.readers;
  }
  return [...byDay.values()];
}

/** Publishes an additive metric only when its complete version split clears the privacy floor. */
export function completeDailyVersionSeries(
  rows: { day: string; bucket: string; n: number }[],
  daily: PublicSubjectStats["daily"],
  // Every tiled metric but the unique estimate, which has its own series builder because a
  // sketch cannot be summed. Derived, so a metric added to the tiles cannot silently miss one.
  metric: Exclude<PublicStatsMetric, "uniqueReaders">,
): PublicSubjectStats["dailyVersions"][typeof metric] {
  const countsByDay = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const versions = countsByDay.get(row.day) ?? new Map<string, number>();
    versions.set(row.bucket, (versions.get(row.bucket) ?? 0) + row.n);
    countsByDay.set(row.day, versions);
  }

  return daily.map((point) => {
    const versions = [...(countsByDay.get(point.day) ?? new Map<string, number>())].map(
      ([versionId, n]) => ({ versionId, n }),
    );
    const total = point[metric];
    if (total === 0) return { day: point.day, versions: [] };

    const attributedTotal = versions.reduce((sum, version) => sum + version.n, 0);
    // The extra condition here, which the unique series has no equivalent of: a counter split has
    // to account for the whole day, or the gap is a version withheld by the split itself.
    const isPublishable =
      attributedTotal === total && publishesVersionSplit(versions.map((version) => version.n));

    return { day: point.day, versions: isPublishable ? versions : null };
  });
}

/**
 * Publishes independent per-version unique estimates only when every visible cell clears k.
 * A reader can occur in more than one version, so these values do not sum to the doco-wide
 * unique total: no query ever unions or adds them into it.
 */
export function completeDailyVersionUniqueSeries(
  rows: { day: string; versionId: string; readers: number }[],
  daily: PublicSubjectStats["daily"],
): PublicSubjectStats["dailyVersions"]["uniqueReaders"] {
  const rowsByDay = new Map<string, { versionId: string; n: number }[]>();
  for (const row of rows) {
    const versions = rowsByDay.get(row.day) ?? [];
    versions.push({ versionId: row.versionId, n: row.readers });
    rowsByDay.set(row.day, versions);
  }

  return daily.map((point) => {
    const versions = rowsByDay.get(point.day) ?? [];
    if (point.uniqueReaders === null) return { day: point.day, versions: null };
    if (point.uniqueReaders === 0) return { day: point.day, versions: [] };
    const isPublishable = publishesVersionSplit(versions.map((version) => version.n));
    return { day: point.day, versions: isPublishable ? versions : null };
  });
}
