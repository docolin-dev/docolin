import { and, asc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "$lib/server/db";
import { ACTION_VERSION_METRICS, VERSION_BREAKDOWN_METRICS } from "$lib/analytics/events";
import { SKETCH_VERSION } from "$lib/analytics/hll";
import { isoDay } from "$lib/analytics/partition-util";
import {
  completeDailyStatsSeries,
  completeDailyVersionSeries,
  completeDailyVersionUniqueSeries,
  STATS_HISTORY_DAYS,
} from "$lib/analytics/stats-series";
import {
  analyticsCounters,
  docoVersionUniquesDaily,
  statsTotal,
  type StatsSubjectType,
} from "$lib/server/db/schema/analytics";
import {
  BREAKDOWN_K,
  COUNTRY_BREAKDOWN_METRIC,
  meetsUniqueFloor,
  publishesBreakdownBucket,
  publishesUniqueCount,
  type PublicSubjectStats,
  type UniqueYear,
} from "$lib/analytics/subject-stats";
import { gateUniqueWindows, type RawUniqueWindow } from "$lib/analytics/unique-windows";
import { projectsPublishingSeveralDocos } from "./project-scope";

export async function readSubjectStats(
  subjectType: StatsSubjectType,
  subjectId: string,
  now = new Date(),
): Promise<PublicSubjectStats> {
  const cutoff = isoDay(new Date(now.getTime() - (STATS_HISTORY_DAYS - 1) * 86_400_000));
  const asOfDay = isoDay(now);
  const [
    totalRows,
    dailyRows,
    dailyVersionRows,
    uniqueRows,
    dailyVersionUniqueRows,
    uniqueWindows,
    hidesCountry,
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
    readUniqueWindows(subjectType, subjectId, asOfDay),
    subjectType === "project" ? publishesOneDoco(subjectId) : Promise.resolve(false),
  ]);

  const totals: Partial<Record<string, number>> = {};
  for (const row of totalRows) {
    if (row.bucket.length === 0) totals[row.metric] = row.n;
  }

  // The subject's read total has to be known before any row can be judged, so the buckets are a
  // second pass. `breakdowns` stays null rather than empty when the subject itself is too quiet,
  // which is what tells the page to explain the floor instead of showing nothing.
  const canPublishBreakdowns = (totals.read ?? 0) >= BREAKDOWN_K;
  // Country rows are only ever written while a project publishes several docos. If it later drops
  // back to one, those rows stay on file, so the same rule is applied again on the way out.
  const allBreakdowns: Partial<Record<string, { bucket: string; n: number }[]>> = {};
  for (const row of totalRows) {
    if (hidesCountry && row.metric === COUNTRY_BREAKDOWN_METRIC) continue;
    if (row.bucket.length > 0 && publishesBreakdownBucket(row.n, totals.read)) {
      (allBreakdowns[row.metric] ??= []).push({ bucket: row.bucket, n: row.n });
    }
  }
  // A day publishes its unique count only when that day also cleared the read floor, the same
  // double gate the CC0 export applies, so the two never disagree about one day.
  const readsByDay = new Map<string, number>();
  for (const row of dailyRows) {
    if (row.metric === "read") readsByDay.set(row.day, row.n);
  }
  const daily = completeDailyStatsSeries(
    dailyRows,
    now,
    uniqueRows.filter((row) => publishesUniqueCount(row.readers, readsByDay.get(row.day) ?? 0)),
  );
  const versionRowsFor = (
    metrics: readonly string[],
  ): { day: string; metric: string; bucket: string; n: number }[] =>
    dailyVersionRows.filter((row) => metrics.includes(row.metric));
  const dailyVersions =
    subjectType === "doco" && canPublishBreakdowns
      ? {
          uniqueReaders: completeDailyVersionUniqueSeries(dailyVersionUniqueRows, daily),
          reads: completeDailyVersionSeries(versionRowsFor(["read.version"]), daily, "reads"),
          pageRequests: completeDailyVersionSeries(
            versionRowsFor(["page_request.version"]),
            daily,
            "pageRequests",
          ),
          aiFetches: completeDailyVersionSeries(
            versionRowsFor(["mcp_fetch.version"]),
            daily,
            "aiFetches",
          ),
          actions: completeDailyVersionSeries(
            versionRowsFor(ACTION_VERSION_METRICS),
            daily,
            "actions",
          ),
        }
      : {
          uniqueReaders: [],
          reads: [],
          pageRequests: [],
          aiFetches: [],
          actions: [],
        };

  return {
    totals,
    breakdowns: canPublishBreakdowns ? allBreakdowns : null,
    daily,
    dailyVersions,
    uniqueWindows: gateUniqueWindows(uniqueWindows, daily, asOfDay),
    breakdownThreshold: BREAKDOWN_K,
  };
}

/** Whether a project publishes too few docos for a breakdown to describe more than one of them. */
async function publishesOneDoco(projectId: string): Promise<boolean> {
  const several = await projectsPublishingSeveralDocos([projectId]);
  return !several.has(projectId);
}

/**
 * The daily-sketch table for a scope and the predicate that selects one subject from it. A kind
 * has no sketches of its own, so it has no source.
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
  asOfDay: string,
): Promise<RawUniqueWindow[]> {
  const source = uniqueSource(subjectType, subjectId);
  if (source === null) return [];

  // Clamp each window's union to a single salt epoch (calendar year). A reader hashes to
  // unrelated registers in different epochs, so a union spanning 1 January would count them
  // twice. See epoch.ts: the year is the largest window over which a union is lossless.
  const result = await db.execute(sql`
    WITH ranges(days) AS (VALUES (7), (30), (90))
    SELECT ranges.days::int AS days,
           round(hll_cardinality(hll_union_agg(sketch) FILTER (
             WHERE day > ${asOfDay}::date - ranges.days
               AND day <= ${asOfDay}::date
               AND day >= date_trunc('year', ${asOfDay}::date)::date
           )))::int AS readers,
           round(hll_cardinality(hll_union_agg(sketch) FILTER (
             WHERE day > ${asOfDay}::date - ranges.days * 2
               AND day <= ${asOfDay}::date - ranges.days
               AND day >= date_trunc('year', (${asOfDay}::date - ranges.days))::date
           )))::int AS "previousReaders"
    FROM ranges
    LEFT JOIN ${source.table}
      ON sketch_version = ${SKETCH_VERSION}
      ${source.subject}
      AND day > ${asOfDay}::date - ranges.days * 2
      AND day <= ${asOfDay}::date
    GROUP BY ranges.days
    ORDER BY ranges.days
  `);
  return (result.rows as unknown as RawUniqueWindow[]).map((row) => ({
    days: row.days,
    readers: row.readers,
    previousReaders: row.previousReaders,
  }));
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

export async function readDocoUniqueYears(docoId: string): Promise<UniqueYear[]> {
  const result = await db.execute(sql`
    SELECT extract(year FROM month)::int AS year,
           round(hll_cardinality(hll_union_agg(sketch)))::int AS readers
    FROM doco_uniques_monthly
    WHERE doco_id = ${docoId} AND sketch_version = ${SKETCH_VERSION}
    GROUP BY extract(year FROM month)
    ORDER BY year
  `);
  return (result.rows as unknown as UniqueYear[]).filter((year) => meetsUniqueFloor(year.readers));
}

export async function readSiteUniqueYears(): Promise<UniqueYear[]> {
  const result = await db.execute(sql`
    SELECT extract(year FROM month)::int AS year,
           round(hll_cardinality(hll_union_agg(sketch)))::int AS readers
    FROM site_uniques_monthly
    WHERE sketch_version = ${SKETCH_VERSION}
    GROUP BY extract(year FROM month)
    ORDER BY year
  `);
  return (result.rows as unknown as UniqueYear[]).filter((year) => meetsUniqueFloor(year.readers));
}

// Aggregated straight from the daily sketches: project uniques are low volume and kept
// (not partitioned/aged out), so there is no separate monthly rollup to read from.
export async function readProjectUniqueYears(projectId: string): Promise<UniqueYear[]> {
  const result = await db.execute(sql`
    SELECT extract(year FROM day)::int AS year,
           round(hll_cardinality(hll_union_agg(sketch)))::int AS readers
    FROM project_uniques_daily
    WHERE project_id = ${projectId} AND sketch_version = ${SKETCH_VERSION}
    GROUP BY extract(year FROM day)
    ORDER BY year
  `);
  return (result.rows as unknown as UniqueYear[]).filter((year) => meetsUniqueFloor(year.readers));
}
