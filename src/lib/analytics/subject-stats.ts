import { REFERRER_HOST_METRIC } from "./buckets";
// Type-only, and it must stay that way: this module reaches the stats page, which a content
// blocker takes down if the bundle pulls in a path containing "events".
import type { BreakdownMetric, VERSION_DIMENSION } from "./events";

/**
 * The k-anonymity floor. A breakdown row needs 25 behind both the row and its subject; a unique
 * count needs 25 readers, and 25 reads as well wherever a comparable read total exists, which a
 * per-year total has none of. Plain totals are deliberately outside it: a read count reveals
 * nothing about who read, and flooring it would leave every new doco showing a blank page
 * instead of its first visitors.
 */
export const BREAKDOWN_K = 25;

/**
 * How far ABOVE its true count a published breakdown bucket may be moved. Never below.
 *
 * One less than the floor, so what is left after subtracting a contribution you sent yourself is
 * as wide as the floor itself. Upward only, because every published bucket has already cleared the
 * floor and a downward offset would push it back under: the export re-applies the floor to what it
 * reads, so a bucket published below it is withdrawn on the next reissue, and a fixed ladder is
 * whole-or-nothing, so one such bucket takes the whole ladder with it.
 *
 * The direction buys nothing else. A one-sided draw and a two-sided one differ by a constant, so
 * they leave an observer the same candidates; a bucket published at the floor exactly still pins
 * its true count, as it did before. The reissue is the whole reason.
 *
 * Here beside the floor it is derived from, because the CC0 manifest publishes this number.
 */
export const PERTURB_BOUND = 24;

/**
 * The country breakdown, which a project, or the site, publishes only while it has several docos.
 *
 * Here rather than beside the event taxonomy because the rule spans the rollup, the read path and
 * the page that renders it, and the page cannot import `analytics/events`: content blockers refuse
 * a request for any path containing "events", which takes the whole component down with it.
 */
export const COUNTRY_BREAKDOWN_METRIC: BreakdownMetric<"page_geo", "country"> = "page_geo.country";

/**
 * The remaining breakdowns the stats surfaces read back, spelled once each.
 *
 * Each names its event AND its dimension in the annotation, so the type has one inhabitant and the
 * rollup's table decides whether the literal is right. Naming only the event would leave an event
 * with two breakdowns accepting either, and a constant named for one could hold the other:
 * `search_click.surface` under a rank heading renders real numbers that misdescribe themselves.
 */
export const SCROLL_DEPTH_METRIC: BreakdownMetric<"scroll_depth", "bucket"> = "scroll_depth.bucket";
export const READ_TIME_METRIC: BreakdownMetric<"read_time", "bucket"> = "read_time.bucket";
export const TAB_CHOICE_METRIC: BreakdownMetric<"tab_choice", "bucket"> = "tab_choice.bucket";
export const KIND_CLICK_METRIC: BreakdownMetric<"kind_click", "bucket"> = "kind_click.bucket";
export const SEARCH_RUN_KIND_METRIC: BreakdownMetric<"search_run", "bucket"> = "search_run.bucket";
export const SEARCH_ZERO_KIND_METRIC: BreakdownMetric<"search_zero", "bucket"> =
  "search_zero.bucket";
export const SEARCH_RUN_SURFACE_METRIC: BreakdownMetric<"search_run", "surface"> =
  "search_run.surface";
export const SEARCH_CLICK_RANK_METRIC: BreakdownMetric<"search_click", "rank"> =
  "search_click.rank";
export const SEARCH_IMPRESSION_SURFACE_METRIC: BreakdownMetric<"search_impression", "surface"> =
  "search_impression.surface";

/**
 * The windows every stats surface offers, in days.
 *
 * One definition because four things must agree: the range buttons, the state they set, the
 * `uniqueWindows` rows the server computes, and the SQL that computes them. A window offered but
 * not computed looks like a subject with no unique readers rather than like a bug.
 */
export const STATS_RANGE_DAYS = [7, 30, 90] as const;
export type StatsRangeDays = (typeof STATS_RANGE_DAYS)[number];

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
 * Whether the gap between a distribution's total and its published rows may itself be shown.
 *
 * Below the floor it may not, and the total has to shrink to the published rows: the ladders are
 * fixed and public, so a remainder covering a single withheld bucket states that bucket's exact
 * count by subtraction and its name by elimination. At or above the floor it covers enough
 * buckets to name none of them, and it is worth drawing so the published shares do not silently
 * rescale to 100%.
 */
export function publishesRemainder(remainder: number): boolean {
  return remainder >= BREAKDOWN_K;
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

/**
 * The metrics the stats page tiles, in the order it tiles them.
 *
 * An array rather than a bare union because the count decides the grid's geometry, and the
 * loading skeleton has to reserve that geometry before it knows anything else.
 */
export const PUBLIC_STATS_METRICS = [
  "uniqueReaders",
  "reads",
  "pageRequests",
  "aiFetches",
  "actions",
] as const;

export type PublicStatsMetric = (typeof PUBLIC_STATS_METRICS)[number];

export interface DailyVersionStats {
  day: string;
  /** Null when the day's split is withheld, empty when the day had no traffic to split. */
  versions: { versionId: string; n: number }[] | null;
}

/**
 * Whether a series has anything to draw.
 *
 * Both states that carry no bars look alike from the outside: a withheld day carries null and a
 * quiet day carries zero. Asking only whether a day has a value therefore answers yes for a
 * series of nothing but quiet days, which is every day for a metric a subject has never seen, and
 * the chart draws an empty frame where it should say so in words. Every series answers this the
 * same way, so no chart can disagree with the one beside it.
 */
export function hasActivity(series: readonly { value: number | null }[]): boolean {
  return series.some((point) => (point.value ?? 0) > 0);
}

/** The version split's shape of the same question: a withheld day is null, a quiet day is []. */
export function hasVersionActivity(series: readonly DailyVersionStats[]): boolean {
  return series.some((point) => point.versions?.some((version) => version.n > 0) === true);
}

/**
 * One breakdown: the buckets that cleared the floor, and the denominator its shares are taken
 * against. `total` is not the sum of `rows`; `publishesRemainder` decides when it includes them.
 */
export interface BreakdownDistribution {
  total: number;
  rows: { bucket: string; n: number }[];
}

/**
 * The metrics whose bucket names a reader cannot enumerate: hostnames, tab labels a doco invents,
 * and kind paths from a taxonomy that grows. Everything else draws from a fixed list published in
 * this repository, and anything not named here is treated as fixed, so a new metric gets the
 * stricter rule until someone decides otherwise.
 */
const OPEN_VOCABULARY_METRICS = new Set<string>([
  REFERRER_HOST_METRIC,
  TAB_CHOICE_METRIC,
  KIND_CLICK_METRIC,
  SEARCH_RUN_KIND_METRIC,
  SEARCH_ZERO_KIND_METRIC,
]);

/**
 * Of one metric's buckets, the ones that may be published, given which of them cleared the floor.
 *
 * A fixed ladder publishes whole or not at all. Its bucket names are all listed in this
 * repository and a total is published beside them, so publishing most of them states each missing
 * one's count by subtraction and its name by elimination. An open vocabulary names nobody that
 * way, so the buckets that cleared the floor stand on their own.
 *
 * Every surface that publishes buckets calls this, because the rule is worth nothing if a second
 * consumer can be written without it.
 */
export function publishableBuckets<T>(
  metric: string,
  buckets: readonly T[],
  clearsFloor: (bucket: T) => boolean,
): T[] {
  const kept = buckets.filter(clearsFloor);
  if (kept.length === buckets.length) return kept;
  return OPEN_VOCABULARY_METRICS.has(metric) ? kept : [];
}

/**
 * The version split's metric suffix, spelled out rather than imported because this module is
 * reachable from the stats page and a content blocker refuses any path reading like
 * "analytics/events" at runtime. The annotation is erased at build, so the taxonomy still decides
 * whether this string is right.
 */
export const VERSION_METRIC_SUFFIX: `.${typeof VERSION_DIMENSION}` = ".version";

/** Whether a metric is a doco's per-version split, which several rules single out. */
export function isVersionMetric(metric: string): boolean {
  return metric.endsWith(VERSION_METRIC_SUFFIX);
}

/**
 * Whether a metric's published buckets have to add up to its parent event's own total.
 *
 * Only where the rollup can leave a bucket UNWRITTEN while still counting the parent, which is
 * the version split alone: a version row is dropped for an observation whose version the doco no
 * longer lists, and a doco's versions are public, so a short split names the missing one.
 *
 * Every other breakdown is left to `publishableBuckets`. Asking one of them to sum would only
 * withhold it: a bot family is recorded for bots alone, so its buckets fall short of the request
 * total by every human visit, and the shortfall is not a name anyone could subtract out.
 */
export function coversWholeMetric(metric: string): boolean {
  return isVersionMetric(metric);
}

/**
 * Whether one day's split across a doco's versions may be published.
 *
 * The same fixed-ladder rule, over a ladder whose entries are version ids: a doco's versions are
 * public, so publishing the ones that cleared the floor beside the ones it dropped says which
 * versions were quiet. Every surface that splits by version asks here, because the site and the
 * export publish the same days to the same reader.
 */
export function publishesVersionSplit(counts: readonly number[]): boolean {
  return counts.length > 0 && counts.every((n) => n >= BREAKDOWN_K);
}

/**
 * Groups stored bucket rows into publishable distributions.
 *
 * A metric drawn from a fixed list is published whole or not at all. Publishing part of one hands
 * back the rest: the reader subtracts the published buckets from the event's own total, which is
 * the same number by another name and is published beside it, and reads the missing bucket's
 * count off the difference and its name off the list. Four scroll bands minus three published is
 * one band, named. The same rule already governs the per-version splits.
 *
 * An open vocabulary has no such list, so a residual names nobody and partial publication is
 * kept: it is the difference between "37 of your readers came from somewhere I will not say" and
 * a menu with one item missing.
 *
 * A metric that keeps no bucket is returned with no rows rather than dropped. Whether to show it
 * is the caller's decision, but whether anything was withheld is only knowable here, and a page
 * that cannot tell "withheld" from "never happened" says the wrong one.
 */
export function buildBreakdowns(
  rows: readonly { metric: string; bucket: string; n: number }[],
  subjectReads: number | null | undefined,
): Partial<Record<string, BreakdownDistribution>> {
  // Summed per bucket, not appended per row. Rows reach here already grouped by the database, but
  // the read path can map several of them onto one name: `withCheckedHost` renames every host
  // that has not earned one to the same sentinel. Two rows sharing a bucket would be two entries
  // with one key, and the distribution is rendered by a keyed each, which throws on a duplicate.
  const byMetric = new Map<string, Map<string, number>>();
  for (const row of rows) {
    if (row.bucket.length === 0) continue;
    const buckets = byMetric.get(row.metric) ?? new Map<string, number>();
    buckets.set(row.bucket, (buckets.get(row.bucket) ?? 0) + row.n);
    byMetric.set(row.metric, buckets);
  }

  const merged = new Map<string, BreakdownDistribution>();
  for (const [metric, buckets] of byMetric) {
    const all = [...buckets].map(([bucket, n]) => ({ bucket, n }));
    // Largest first, ties by bucket name so the order is stable across reads. The stored rows
    // have no order of their own, and consumers that show only the first few would otherwise be
    // presenting an arbitrary subset as the biggest.
    all.sort((left, right) =>
      right.n === left.n ? left.bucket.localeCompare(right.bucket) : right.n - left.n,
    );
    const total = all.reduce((sum, row) => sum + row.n, 0);
    const rows = publishableBuckets(metric, all, (row) =>
      publishesBreakdownBucket(row.n, subjectReads),
    );
    // The gap between the total and the published rows is drawn only when it covers enough
    // buckets to name none of them. When it does not, the total shrinks to the rows and the
    // shares then sum to 100%. With no rows there are no shares, so the total stays whole and
    // keeps saying how much the metric saw.
    const withheld = total - rows.reduce((sum, row) => sum + row.n, 0);
    const hidesRemainder = rows.length > 0 && withheld > 0 && !publishesRemainder(withheld);
    merged.set(metric, { total: hidesRemainder ? total - withheld : total, rows });
  }
  return Object.fromEntries(merged);
}

declare const movedBrand: unique symbol;

/**
 * Distributions that have been through the offsets, which is the last thing that happens to them.
 *
 * A brand rather than a comment, for the same reason the export's counter rows carry one: skipping
 * the step is an omission, and an omission is invisible. Only the module that reads the secret can
 * produce this, so a page that forgets to move its figures does not compile.
 */
export type PublishedBreakdowns = Partial<Record<string, BreakdownDistribution>> & {
  readonly [movedBrand]: true;
};

export interface PublicSubjectStats {
  totals: Partial<Record<string, number>>;
  breakdowns: PublishedBreakdowns | null;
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
    days: StatsRangeDays;
    /** The span the figure covers. Below `days` early in the year; label from this, not `days`. */
    coversDays: number;
    readers: number | null;
    previousReaders: number | null;
  }[];
  /** Unique readers per calendar year, already past the floor. Also gates the breakdowns. */
  uniqueYears: UniqueYear[];
  breakdownThreshold: number;
  /**
   * The metrics that had data and published none of it, by name.
   *
   * Names rather than a flag, because the question is asked per section: a page that knows only
   * that something somewhere was withheld has to drop a floored section silently, and a consumer
   * reading a single boolean cannot tell a subject entirely under the floor from one where a
   * crawler bucket fell short in a metric nothing renders. Which it was is only knowable here,
   * where a metric with data and no publishable rows is still distinguishable from one nobody
   * produced.
   */
  withheldMetrics: string[];
  /**
   * The newest day these figures cover: rolled, and past the late-arrival window, so nothing
   * published for it can change afterwards. Always some days behind today, and further behind
   * whenever the rollup is, which is why the page states it rather than implying today.
   *
   * Null while the rollup has never produced a day. Every figure here is then zero because none
   * has been counted yet, which is a different thing from nobody having read, and a page that
   * named a day would be asserting the second.
   */
  asOfDay: string | null;
}

export interface UniqueYear {
  year: number;
  readers: number;
}
