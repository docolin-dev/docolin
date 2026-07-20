/** The k-anonymity floor: nothing derived from fewer than 25 observations is ever published. */
export const BREAKDOWN_K = 25;

/**
 * The country breakdown, which a project publishes only while it has several docos.
 *
 * Here rather than beside the event taxonomy because the rule spans the rollup, the read path and
 * the page that renders it, and the page cannot import `analytics/events`: content blockers refuse
 * a request for any path containing "events", which takes the whole component down with it.
 */
export const COUNTRY_BREAKDOWN_METRIC = "page_geo.country";

/**
 * Cache policy for every public stats response. The HTML and the JSON are identical for every
 * reader, so they are cached at the edge for an hour and served stale for a day while they
 * refresh; the browser always revalidates.
 */
export const PUBLIC_STATS_CACHE_CONTROL =
  "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400";

/**
 * Whether a unique-reader cardinality itself clears the privacy floor. Necessary everywhere a
 * unique count is shown, and sufficient for a figure that has no read total to be measured
 * against, such as a per-year total.
 */
export function meetsUniqueFloor(readers: number | null | undefined): boolean {
  return readers != null && readers >= BREAKDOWN_K;
}

/**
 * Whether a unique-reader count may be published for a period: the count clears the floor, and
 * the subject was also read at least that many times over the same period.
 *
 * The second half matters because uniques and reads are counted differently. A unique register
 * is written on every page request, while a `read` needs the dwell threshold, so a subject can
 * reach 25 unique readers while barely being read at all. Requiring both keeps a subject that
 * quiet from publishing an audience figure.
 *
 * The live read path and the CC0 export call this same predicate, so a count withheld from the
 * open-data feed cannot appear on the public pages.
 */
export function publishesUniqueCount(
  readers: number | null | undefined,
  reads: number | null | undefined,
): boolean {
  return meetsUniqueFloor(readers) && reads != null && reads >= BREAKDOWN_K;
}

/**
 * Whether one row of a breakdown may be published: the row itself clears the floor, and so does
 * the subject it belongs to. The double gate stops a quiet subject publishing anything, and stops
 * one rare row inside an otherwise busy subject from standing out.
 */
export function publishesBreakdownBucket(
  bucketCount: number | null | undefined,
  subjectReads: number | null | undefined,
): boolean {
  return (
    bucketCount != null &&
    bucketCount >= BREAKDOWN_K &&
    subjectReads != null &&
    subjectReads >= BREAKDOWN_K
  );
}

export type PublicStatsMetric =
  | "uniqueReaders"
  | "reads"
  | "pageRequests"
  | "aiFetches"
  | "actions";

export interface DailyVersionStats {
  day: string;
  versions: { versionId: string; n: number }[] | null;
}

export interface PublicSubjectStats {
  totals: Partial<Record<string, number>>;
  breakdowns: Partial<Record<string, { bucket: string; n: number }[]>> | null;
  daily: {
    day: string;
    reads: number;
    aiFetches: number;
    pageRequests: number;
    actions: number;
    uniqueReaders: number | null;
  }[];
  dailyVersions: Record<PublicStatsMetric, DailyVersionStats[]>;
  uniqueWindows: {
    days: 7 | 30 | 90;
    /** The span the figure covers. Below `days` early in the year; label from this, not `days`. */
    coversDays: number;
    readers: number | null;
    previousReaders: number | null;
  }[];
  breakdownThreshold: number;
}

export interface UniqueYear {
  year: number;
  readers: number;
}
