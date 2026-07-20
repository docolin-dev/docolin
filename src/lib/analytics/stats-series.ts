import { isoDay } from "./partition-util";
import { ACTION_EVENTS } from "./reader-actions";
import { BREAKDOWN_K, type PublicSubjectStats } from "./subject-stats";

const ACTION_METRICS = new Set<string>(ACTION_EVENTS);

export const STATS_HISTORY_DAYS = 180;

/** Builds a continuous UTC series so charts show quiet days as zero instead of bridging gaps. */
export function completeDailyStatsSeries(
  rows: { day: string; metric: string; n: number }[],
  now: Date,
  uniqueRows: { day: string; readers: number }[] = [],
): PublicSubjectStats["daily"] {
  const byDay = new Map<string, PublicSubjectStats["daily"][number]>();
  for (let offset = STATS_HISTORY_DAYS - 1; offset >= 0; offset -= 1) {
    const date = new Date(now.getTime() - offset * 86_400_000);
    const day = isoDay(date);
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
    if (row.metric === "read") item.reads += row.n;
    else if (row.metric === "mcp_fetch") item.aiFetches += row.n;
    else if (row.metric === "page_request") item.pageRequests += row.n;
    else if (ACTION_METRICS.has(row.metric)) item.actions += row.n;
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
  metric: "reads" | "pageRequests" | "aiFetches" | "actions",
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
    const isPublishable =
      versions.length > 0 &&
      attributedTotal === total &&
      versions.every((version) => version.n >= BREAKDOWN_K);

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
    const isPublishable =
      versions.length > 0 && versions.every((version) => version.n >= BREAKDOWN_K);
    return { day: point.day, versions: isPublishable ? versions : null };
  });
}
