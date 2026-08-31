import { and, asc, countDistinct, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "$lib/server/db";
import { REFERRER_HOST_METRIC, withCheckedHost } from "$lib/analytics/buckets";
import {
  STATS_METRIC_EVENTS,
  VERSION_BREAKDOWN_METRICS,
  versionMetric,
} from "$lib/analytics/events";
import { SKETCH_VERSION } from "$lib/analytics/hll";
import { addUtcDays, completedUtcDay, settledThroughDay } from "$lib/analytics/rollup-days";
import { readRollupCursor } from "./rollup-cursor";
import {
  completeDailyStatsSeries,
  completeDailyVersionSeries,
  completeDailyVersionUniqueSeries,
  STATS_HISTORY_DAYS,
} from "./stats-series";
import {
  analyticsCounters,
  docoVersionUniquesDaily,
  statsTotal,
  type StatsSubjectType,
} from "$lib/server/db/schema/analytics";
import { withoutSingleDocoCountryRows } from "$lib/analytics/country-scope";
import {
  BREAKDOWN_K,
  buildBreakdowns,
  meetsUniqueFloor,
  publishesUniqueCount,
  STATS_RANGE_DAYS,
  type DailyVersionStats,
  type PublicStatsMetric,
  type PublicSubjectStats,
  type UniqueYear,
} from "$lib/analytics/subject-stats";
import { gateUniqueWindows, type RawUniqueWindow } from "$lib/analytics/unique-windows";
import { publishedDocoScope, siteHidesCountry } from "./project-scope";
import { offsetSubjectOf } from "$lib/analytics/subject-alias";
import { perturbedBreakdowns } from "./perturb-env";

export async function readSubjectStats(
  subjectType: StatsSubjectType,
  subjectId: string,
  now = new Date(),
): Promise<PublicSubjectStats> {
  // Everything ends at the newest day that is both rolled and final, so no published figure can
  // change after a reader has seen it. Two things move that day back. A day the rollup has not
  // reached has no rows, and drawing it as a day with no traffic would shorten the current period
  // against a whole previous one and publish a decline that never happened. A day still inside
  // the late-arrival window has rows, but they can still grow, so two readers a day apart would
  // see different numbers for the same day.
  // Awaited before the queries because every window and the series anchor derive from it.
  const cursor = await readRollupCursor();
  const completedDay = completedUtcDay(now);
  const rolledThrough = cursor !== null && cursor < completedDay ? cursor : completedDay;
  const windowEnd = settledThroughDay(rolledThrough);
  // The day the figures are complete through, and null while the rollup has never produced one.
  // A null cursor reaches `windowEnd` by the same path a caught-up one does, so publishing it
  // would put a confident date over a page of zeros in the one state where nothing has ever run,
  // and that date is the only sign of life this feature has.
  const asOfDay = cursor === null ? null : windowEnd;
  const cutoff = addUtcDays(windowEnd, -(STATS_HISTORY_DAYS - 1));
  const [
    totalRows,
    dailyRows,
    dailyVersionRows,
    uniqueRows,
    dailyVersionUniqueRows,
    uniqueWindows,
    uniqueYears,
    docoScope,
    hidesSite,
    referrerDayRows,
  ] = await Promise.all([
    db
      .select({ metric: statsTotal.metric, bucket: statsTotal.bucket, n: statsTotal.n })
      .from(statsTotal)
      .where(and(eq(statsTotal.subjectType, subjectType), eq(statsTotal.subjectId, subjectId))),
    db
      .select({
        day: analyticsCounters.day,
        metric: analyticsCounters.metric,
        n: analyticsCounters.n,
      })
      .from(analyticsCounters)
      .where(
        and(
          eq(analyticsCounters.subjectType, subjectType),
          eq(analyticsCounters.subjectId, subjectId),
          eq(analyticsCounters.bucket, ""),
          gte(analyticsCounters.day, cutoff),
        ),
      )
      .orderBy(asc(analyticsCounters.day)),
    subjectType === "doco"
      ? db
          .select({
            day: analyticsCounters.day,
            metric: analyticsCounters.metric,
            bucket: analyticsCounters.bucket,
            n: analyticsCounters.n,
          })
          .from(analyticsCounters)
          .where(
            and(
              eq(analyticsCounters.subjectType, subjectType),
              eq(analyticsCounters.subjectId, subjectId),
              inArray(analyticsCounters.metric, VERSION_BREAKDOWN_METRICS),
              gte(analyticsCounters.day, cutoff),
            ),
          )
          .orderBy(asc(analyticsCounters.day))
      : Promise.resolve([]),
    readDailyUniqueReaders(subjectType, subjectId, cutoff),
    readDailyVersionUniqueReaders(subjectType, subjectId, cutoff),
    readUniqueWindows(subjectType, subjectId, windowEnd),
    readUniqueYears(subjectType, subjectId),
    // The two facts the shared country rule needs. Looked up here rather than inside it so they
    // ride along with every other query instead of costing this page a round trip of its own.
    subjectType === "project"
      ? publishedDocoScope([subjectId])
      : Promise.resolve({
          publishesSeveral: new Set<string>(),
          soleDoco: new Map<string, string>(),
        }),
    subjectType === "site" ? siteHidesCountry() : Promise.resolve(false),
    // How many separate days each referrer host has sent traffic to this subject. The daily rows
    // carry the day the all-time totals have lost, so no extra table is needed to tell a site
    // that keeps linking a doco from one burst of requests carrying an invented host.
    db
      .select({ bucket: analyticsCounters.bucket, days: countDistinct(analyticsCounters.day) })
      .from(analyticsCounters)
      .where(
        and(
          eq(analyticsCounters.subjectType, subjectType),
          eq(analyticsCounters.subjectId, subjectId),
          eq(analyticsCounters.metric, REFERRER_HOST_METRIC),
        ),
      )
      .groupBy(analyticsCounters.bucket),
  ]);
  const referrerDays = new Map(referrerDayRows.map((row) => [row.bucket, row.days]));

  const totals: Partial<Record<string, number>> = {};
  for (const row of totalRows) {
    if (row.bucket.length === 0) totals[row.metric] = row.n;
  }

  // Unique readers, not reads: the beacon is unauthenticated, so 25 requests from one machine
  // are 25 reads but one register, and gating on reads would open a quiet subject's breakdowns,
  // and its project's country split, to anyone willing to loop. `uniqueYears` is already past
  // the floor, so a year surviving in it is a year that cleared 25.
  const canPublishBreakdowns = uniqueYears.length > 0;
  // Country rows are only ever written while a project, or the site, publishes several docos. If
  // it later drops back to one, those rows stay on file, so the rule is applied again on the way
  // out, through the same filter the rollup and the export publish through.
  const computedBreakdowns = buildBreakdowns(
    withCheckedHost(
      withoutSingleDocoCountryRows(
        totalRows,
        (row) => ({ subjectType, subjectId, metric: row.metric }),
        docoScope.publishesSeveral,
        hidesSite,
      ),
      (row) => referrerDays.get(row.bucket) ?? 0,
    ),
    totals.read,
  );
  // `buildBreakdowns` deliberately returns a metric that kept no bucket with no rows rather than
  // dropping it, so that "withheld" stays distinguishable from "never happened". Naming those
  // metrics is what carries the distinction to the surfaces: a consumer that only knew something
  // somewhere had been withheld would have to drop a floored section without saying why.
  //
  // The subject floor withholds every metric at once and the row floor withholds them one at a
  // time, and a consumer should not have to know which applied.
  const entries = Object.entries(computedBreakdowns);
  const allBreakdowns = Object.fromEntries(
    entries.filter(([, value]) => (value?.rows.length ?? 0) > 0),
  );
  const withheldMetrics = entries
    .filter(([, value]) => !canPublishBreakdowns || (value?.rows.length ?? 0) === 0)
    .map(([metric]) => metric);
  // Drawn under the doco when this project publishes only that doco, so the two do not hand an
  // observer two independent samples of one true count.
  const offsetSubject = offsetSubjectOf({ subjectType, subjectId }, docoScope.soleDoco);
  const publishedBreakdowns = canPublishBreakdowns
    ? await perturbedBreakdowns(offsetSubject.subjectType, offsetSubject.subjectId, allBreakdowns)
    : null;
  // When the secret is missing every metric is named as withheld, not just the ones the floor
  // withheld, so a consumer is not told that nothing was withheld while everything was.
  const publishedWithheld =
    canPublishBreakdowns && publishedBreakdowns === null
      ? entries.map(([m]) => m)
      : withheldMetrics;
  // A day publishes its unique count only when that day also cleared the read floor, the same
  // double gate the CC0 export applies, so the two never disagree about one day.
  const readsByDay = new Map<string, number>();
  for (const row of dailyRows) {
    if (row.metric === "read") readsByDay.set(row.day, row.n);
  }
  const daily = completeDailyStatsSeries(
    dailyRows,
    windowEnd,
    uniqueRows.filter((row) => publishesUniqueCount(row.readers, readsByDay.get(row.day) ?? 0)),
  );
  const versionRowsFor = (
    metrics: readonly string[],
  ): { day: string; metric: string; bucket: string; n: number }[] =>
    dailyVersionRows.filter((row) => metrics.includes(row.metric));
  // Built from the same table the rollup writes from, so a tile cannot be given a series here that
  // no event feeds, and an event added to a tile reaches this without a second edit.
  const versionSeries = (
    publishes: boolean,
  ): Record<Exclude<PublicStatsMetric, "uniqueReaders">, DailyVersionStats[]> =>
    Object.fromEntries(
      Object.entries(STATS_METRIC_EVENTS).map(([tile, events]) => [
        tile,
        publishes
          ? completeDailyVersionSeries(
              versionRowsFor(events.map(versionMetric)),
              daily,
              tile as Exclude<PublicStatsMetric, "uniqueReaders">,
            )
          : [],
      ]),
    ) as Record<Exclude<PublicStatsMetric, "uniqueReaders">, DailyVersionStats[]>;
  const publishesVersions = subjectType === "doco" && canPublishBreakdowns;
  const dailyVersions = {
    uniqueReaders: publishesVersions
      ? completeDailyVersionUniqueSeries(dailyVersionUniqueRows, daily)
      : [],
    ...versionSeries(publishesVersions),
  };

  return {
    totals,
    breakdowns: publishedBreakdowns,
    daily,
    dailyVersions,
    uniqueWindows: gateUniqueWindows(uniqueWindows, daily, windowEnd),
    uniqueYears,
    breakdownThreshold: BREAKDOWN_K,
    withheldMetrics: publishedWithheld,
    asOfDay,
  };
}

/**
 * The daily-sketch table for a scope and the predicate that selects one subject from it. A kind
 * has no sketches of its own, so it has no source.
 *
 * Not for a yearly figure, however alike this and `yearSource` look. Doco daily partitions are
 * dropped as they age, so reading a year from here would quietly turn it into "the last thirteen
 * months" and keep looking plausible forever.
 */
function uniqueSource(
  subjectType: StatsSubjectType,
  subjectId: string,
): { table: SQL; subject: SQL } | null {
  if (subjectType === "doco") {
    return { table: sql`doco_uniques_daily`, subject: sql`AND doco_id = ${subjectId}` };
  }
  if (subjectType === "site") return { table: sql`site_uniques_daily`, subject: sql`` };
  if (subjectType === "project") {
    return { table: sql`project_uniques_daily`, subject: sql`AND project_id = ${subjectId}` };
  }
  return null;
}

async function readUniqueWindows(
  subjectType: StatsSubjectType,
  subjectId: string,
  windowEnd: string,
): Promise<RawUniqueWindow[]> {
  const source = uniqueSource(subjectType, subjectId);
  if (source === null) return [];

  // Clamp each window's union to a single salt epoch (calendar year). A reader hashes to
  // unrelated registers in different epochs, so a union spanning 1 January would count them
  // twice. See epoch.ts: the year is the largest window over which a union is lossless.
  // Built from the same constant the range buttons offer, so a window can never be selectable
  // without being computed. sql.raw is safe here: these are integer literals from a frozen array.
  const ranges = sql.raw(STATS_RANGE_DAYS.map((days) => `(${String(days)})`).join(", "));
  const result = await db.execute(sql`
    WITH ranges(days) AS (VALUES ${ranges})
    SELECT ranges.days::int AS days,
           round(hll_cardinality(hll_union_agg(sketch) FILTER (
             WHERE day > ${windowEnd}::date - ranges.days
               AND day <= ${windowEnd}::date
               AND day >= date_trunc('year', ${windowEnd}::date)::date
           )))::int AS readers,
           round(hll_cardinality(hll_union_agg(sketch) FILTER (
             WHERE day > ${windowEnd}::date - ranges.days * 2
               AND day <= ${windowEnd}::date - ranges.days
               AND day >= date_trunc('year', (${windowEnd}::date - ranges.days))::date
           )))::int AS "previousReaders"
    FROM ranges
    LEFT JOIN ${source.table}
      ON sketch_version = ${SKETCH_VERSION}
      ${source.subject}
      AND day > ${windowEnd}::date - ranges.days * 2
      AND day <= ${windowEnd}::date
    GROUP BY ranges.days
    ORDER BY ranges.days
  `);
  return result.rows as unknown as RawUniqueWindow[];
}

async function readDailyVersionUniqueReaders(
  subjectType: StatsSubjectType,
  subjectId: string,
  cutoff: string,
): Promise<{ day: string; versionId: string; readers: number }[]> {
  if (subjectType !== "doco") return [];
  const rows = await db
    .select({
      day: docoVersionUniquesDaily.day,
      versionId: docoVersionUniquesDaily.versionId,
      readers: sql<number>`round(hll_cardinality(${docoVersionUniquesDaily.sketch}))::int`,
    })
    .from(docoVersionUniquesDaily)
    .where(
      and(
        eq(docoVersionUniquesDaily.docoId, subjectId),
        eq(docoVersionUniquesDaily.sketchVersion, SKETCH_VERSION),
        gte(docoVersionUniquesDaily.day, cutoff),
      ),
    )
    .orderBy(asc(docoVersionUniquesDaily.day));
  return rows;
}

async function readDailyUniqueReaders(
  subjectType: StatsSubjectType,
  subjectId: string,
  cutoff: string,
): Promise<{ day: string; readers: number }[]> {
  const source = uniqueSource(subjectType, subjectId);
  if (source === null) return [];
  const result = await db.execute(sql`
    SELECT day::text AS day,
           round(hll_cardinality(sketch))::int AS readers
    FROM ${source.table}
    WHERE sketch_version = ${SKETCH_VERSION} ${source.subject}
      AND day >= ${cutoff}::date
    ORDER BY day
  `);
  return result.rows as unknown as { day: string; readers: number }[];
}

/**
 * Where a scope's yearly unions come from, and which column carries the date.
 *
 * Doco daily partitions are dropped as they age, so a doco year can only come from the monthly
 * unions, which are kept forever. Site days are kept too, but its monthly union is already built,
 * so a year reads twelve rows instead of three hundred. Projects have no monthly table at all.
 */
function yearSource(
  subjectType: StatsSubjectType,
  subjectId: string,
): { table: SQL; subject: SQL; dateColumn: SQL } | null {
  if (subjectType === "doco") {
    return {
      table: sql`doco_uniques_monthly`,
      subject: sql`AND doco_id = ${subjectId}`,
      dateColumn: sql`month`,
    };
  }
  if (subjectType === "site") {
    return { table: sql`site_uniques_monthly`, subject: sql``, dateColumn: sql`month` };
  }
  if (subjectType === "project") {
    return {
      table: sql`project_uniques_daily`,
      subject: sql`AND project_id = ${subjectId}`,
      dateColumn: sql`day`,
    };
  }
  return null;
}

/**
 * Unique readers per calendar year, already past the floor.
 *
 * A year is the largest window a union is lossless over, because a reader hashes to unrelated
 * registers once the salt rotates. Every scope reads it the same way, so a change to the floor
 * or to the sketch-version filter cannot land on two of three.
 */
async function readUniqueYears(
  subjectType: StatsSubjectType,
  subjectId: string,
): Promise<UniqueYear[]> {
  const source = yearSource(subjectType, subjectId);
  if (source === null) return [];
  const result = await db.execute(sql`
    SELECT extract(year FROM ${source.dateColumn})::int AS year,
           round(hll_cardinality(hll_union_agg(sketch)))::int AS readers
    FROM ${source.table}
    WHERE sketch_version = ${SKETCH_VERSION} ${source.subject}
    GROUP BY extract(year FROM ${source.dateColumn})
    ORDER BY year
  `);
  return (result.rows as unknown as UniqueYear[]).filter((year) => meetsUniqueFloor(year.readers));
}
