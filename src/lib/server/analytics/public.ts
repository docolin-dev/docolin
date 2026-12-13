import { sql } from "drizzle-orm";
import { executeHttpBatch } from "../db";
import { actions } from "../../stats/dimensions";
import { applicable, metrics } from "../../stats/quantize";
import { partial } from "../../stats/degradation";
import type {
  PublicSubjectStats as Stats,
  DailyPoint,
  DailyVersionStats,
  UniqueEstimateResult,
  ReaderAction,
  BreakdownKey,
  QuantizedBreakdown,
  EvidenceVersion,
  VersionMetric,
} from "../../stats/types";
import { plusDays } from "./accumulator/storage";

type Scope = Stats["scope"];
interface Day {
  day: string;
  status: string;
  flags: string[];
  failed: number;
  unverified: number;
  key: string | null;
}
interface Count {
  metric: string;
  bucket: string;
  n: number | string;
  day?: string;
  id?: string;
}
interface Estimate {
  readers: number;
  reads: number | string;
  broken?: boolean;
  year?: number;
  width?: number;
}
interface Snapshot {
  metric: BreakdownKey;
  payload: Omit<QuantizedBreakdown, "asOfDay">;
  day: string;
}
interface State {
  eligible: boolean;
  start: string | null;
  end: string;
  frontier: string | null;
  launch: string | null;
  pruned: string | null;
  observed: string | null;
}
export function counts(
  scope: Scope,
  rows: Count[],
): Omit<Stats["totals"], "status" | "degradedClasses"> {
  const actionCounts = Object.fromEntries(actions.map((k) => [k, 0])) as Record<
    ReaderAction,
    number
  >;
  const get = (metric: string): number => Number(rows.find((r) => r.metric === metric)?.n ?? 0);
  for (const r of rows)
    if (r.metric === "actions" && actions.some((k) => k === r.bucket))
      actionCounts[r.bucket as ReaderAction] += Number(r.n);
  return {
    pageViews: get("page_views"),
    reads: get("reads"),
    aiFetches: get("ai_fetches"),
    actions: Object.values(actionCounts).reduce((a, b) => a + b, 0),
    actionCounts,
    ...(scope === "site" ? { searches: get("search_run"), searchZeros: get("search_zero") } : {}),
    searchImpressions: get("search_impression"),
    searchClicks: get("search_click"),
  };
}
const below = { status: "below_floor", minReaders: 25, minReads: 25 } as const;
export function estimate(
  row: Estimate | undefined,
  days: Day[],
  width?: number,
  clamped = false,
  pruned = false,
): UniqueEstimateResult {
  const keys = new Set(days.flatMap((d) => (d.key ? [d.key] : [])));
  if (row?.broken || keys.has("mixed") || keys.size > 1)
    return { status: "unavailable", reason: "key_continuity_lost" };
  const settled = days.filter((d) => d.status === "settled");
  const lostDays = days.length - settled.length,
    degradedDays = settled.filter((d) => partial(d.flags, "readers")).length;
  const incomplete = !!(lostDays || degradedDays || pruned);
  const readers = Math.round(row?.readers ?? 0);
  if (!settled.length || readers < 25 || Number(row?.reads ?? 0) < 25)
    return !settled.length || incomplete
      ? { status: "unavailable", reason: "missing_coverage" }
      : below;
  const step = readers < 1000 ? 5 : 10 ** (Math.floor(Math.log10(readers)) - 2);
  return {
    status: "published",
    count: Math.floor(readers / step) * step,
    incomplete,
    lostDays,
    degradedDays,
    ...(width ? { effectiveWindowDays: days.length, clampedToYearStart: clamped } : {}),
  };
}

interface DailyEstimate {
  day: string;
  key: string;
  readers: number;
}
export function dailyReaders(
  day: Day | undefined,
  sketch: DailyEstimate | undefined,
  reads: number,
  prunedThrough: string | null,
): number | null {
  if (
    !day ||
    !sketch ||
    day.status !== "settled" ||
    day.day !== sketch.day ||
    day.key !== sketch.key ||
    (prunedThrough !== null && day.day <= prunedThrough)
  )
    return null;
  const result = estimate({ readers: sketch.readers, reads }, [day]);
  return result.status === "published" ? result.count : null;
}

function breakdowns(
  scope: Scope,
  state: State,
  qualified: boolean,
  snapshots: Snapshot[],
): Stats["breakdowns"] {
  if (!state.launch || !state.frontier || state.launch > state.frontier)
    return { status: "unavailable", reason: "not_started" };
  if (!qualified) return below;
  const shown: Partial<Record<BreakdownKey, QuantizedBreakdown>> = {},
    omittedReasons: Partial<Record<BreakdownKey, "pending_cohort">> = {};
  for (const metric of metrics) {
    if (!applicable(scope, metric)) continue;
    const row = snapshots.find((r) => r.metric === metric);
    if (row) shown[metric] = { ...row.payload, asOfDay: row.day };
    else omittedReasons[metric] = "pending_cohort";
  }
  return Object.keys(shown).length
    ? {
        status: "published",
        quantizationStep: 25,
        reservedSlack: 25,
        metrics: shown,
        omittedReasons,
      }
    : { status: "pending_cohort", minCohortEvents: 25, minCohortNetworks: 25 };
}

export function evidenceQuery(id: string): ReturnType<typeof sql> {
  // Mirror recompute-core. Rank before excluding take-backs so an earlier
  // vote cannot resurface. No stamp IDs, notes or voter data leave SQL.
  return sql`with ledger as materialized (
 select s.id,s.outcome,s.source,s.retracts_stamp_id,s.voter_user_id,
 row_number() over (partition by s.version_id,s.voter_user_id order by s.created_at desc,s.id desc) as position
 from stamps s join versions v on v.id=s.version_id where v.doco_id=${id}::uuid
), effective as (
 select outcome,source from ledger l where (voter_user_id is null or position=1) and retracts_stamp_id is null
 and not exists(select from ledger r where r.retracts_stamp_id=l.id)
), summary as (
 select count(*)::int "totalStamps",count(*) filter(where outcome='worked')::int worked,
 count(*) filter(where outcome='worked_with_caveats')::int caveats,
 count(*) filter(where outcome='didnt_work')::int failed,
 count(*) filter(where source in ('agent_read','agent_executed'))::int agent from effective
)
select v.title, v.id::text "versionId",v.version_number "versionNumber",v.version_tag "versionTag",
 (v.published_at at time zone 'UTC')::date::text "publishedDay",v.verification_score score,summary.*
 from docos d join versions v on v.id=d.latest_published_version_id and v.doco_id=d.id
 cross join summary where d.id=${id}::uuid`;
}

export interface VersionCount {
  day: string;
  versionId: string;
  metric: VersionMetric;
  n: number;
}

// Withhold the entire split if any version was too quiet, fell outside the
// catalogue, or was missed. Otherwise the headline would reveal the remainder.
export function versionSeries(
  days: DailyPoint[],
  rows: VersionCount[],
): NonNullable<Stats["dailyVersions"]> {
  function series(metric: VersionMetric): DailyVersionStats[] {
    const grouped = new Map<string, { versionId: string; n: number }[]>();
    for (const row of rows) {
      if (row.metric !== metric) continue;
      const entries = grouped.get(row.day) ?? [];
      entries.push({ versionId: row.versionId, n: row.n });
      grouped.set(row.day, entries);
    }
    return days.map((point) => {
      const entries = grouped.get(point.day) ?? [];
      const complete =
        point.coverage === "settled" &&
        !partial(point.degradedClasses, metric === "aiFetches" ? "mcp" : "versions") &&
        (metric === "aiFetches" || !partial(point.degradedClasses, "headlines")) &&
        entries.every((v) => v.n >= 25) &&
        entries.reduce((sum, v) => sum + v.n, 0) === point[metric];
      return { day: point.day, versions: complete ? entries : null };
    });
  }
  return {
    pageViews: series("pageViews"),
    reads: series("reads"),
    aiFetches: series("aiFetches"),
    actions: series("actions"),
  };
}

export async function readSubjectStats(scope: Scope, id = ""): Promise<Stats | null> {
  const today = sql`(transaction_timestamp() at time zone 'UTC')::date`;
  const observed = sql`(select value::date from meta where key='pango_history_last_day')`;
  const historyEnd = sql`coalesce(${observed},${today})`;
  // A pending day is a chart gap, never the end of a published reader window.
  const frontier = sql`(select max(day) from analytics_days where status in ('settled','lost') and day<${today})`;
  const eligible =
    scope === "site"
      ? sql`true`
      : scope === "project"
        ? sql`exists(select from projects p join git_sources g on g.project_id=p.id where p.id=${id}::uuid)`
        : sql`exists(select from docos d join git_sources g on g.id=d.git_source_id and g.project_id=d.project_id join versions v on v.id=d.latest_published_version_id and v.doco_id=d.id where d.id=${id}::uuid and d.path_in_source is not null)`;
  const subject = sql`subject_type=${scope} and subject_id=${id}`;
  const catalogue = sql`select id,created_at from versions where doco_id=${id}::uuid order by created_at desc,id desc limit 50`;
  const data = await executeHttpBatch([
    sql`select ${eligible} eligible,(${today}-1)::text "end",${frontier}::text frontier,
(select value from meta where key='analytics_start_day') "start",
(select value from meta where key='breakdowns_start_day' and exists(select from meta where key='breakdowns_publish_enabled' and value='true')) launch,
(select value from meta where key='uniques_pruned_through_day') pruned,
(select value from meta where key='pango_history_last_day') observed`,
    sql`select day::text,status,to_json(degraded_classes) flags,unverified_slots unverified,failed_slots failed,sketch_key_id key from analytics_days where day<${today} order by day`,
    sql`select metric,bucket,n from analytics_totals where ${subject} and metric in ('page_views','reads','actions','ai_fetches','search_run','search_zero','search_click','search_impression')`,
    sql`select day::text,metric,bucket,n from analytics_counters_daily where ${subject} and day>=${today}-90 and day<${today}`,
    sql`select y.year,y.continuity_broken broken,coalesce(hll_cardinality(u.sketch),0) readers,coalesce(u.reads,0) reads from analytics_years y left join analytics_uniques_yearly u on u.year=y.year and u.scope=${scope} and u.subject_id=${id} and u.sketch_version=1 order by y.year`,
    sql`with windows as (select width,last,greatest(last+1-width,date_trunc('year',last::timestamp)::date,(select value::date from meta where key='analytics_start_day'),(select value::date+1 from meta where key='uniques_pruned_through_day')) first from unnest(array[7,30,90]) width cross join (select ${frontier} as last) f)
select width,(select coalesce(hll_cardinality(hll_union_agg(sketch)),0) from analytics_uniques_daily where scope=${scope} and subject_id=${id} and sketch_version=1 and day between first and last) readers,
(select coalesce(sum(n),0) from analytics_counters_daily where ${subject} and metric='reads' and bucket='' and day between first and last) reads from windows`,
    sql`select metric,published_as_of_day::text as day,published_json payload from analytics_breakdown_snapshots where ${subject} and published_json is not null`,
    sql`select day::text as day, key_id as key, hll_cardinality(sketch) as readers
      from analytics_uniques_daily where scope=${scope} and subject_id=${id} and sketch_version=1
      and day>=${today}-90 and day<${today}`,
    ...(scope === "doco"
      ? [
          sql`select v.id::text id,t.metric,t.bucket,t.n from (${catalogue}) v left join analytics_totals t on t.subject_type='doco_version' and t.subject_id=v.id::text order by v.created_at desc,v.id desc`,
          sql`select version_id::text "versionId",day::text,score,stamp_count "stampCount" from (${catalogue}) v cross join lateral (
            select * from pango_history where version_id=v.id and day>=${historyEnd}-364
            union all
            (select * from pango_history where version_id=v.id and day<${historyEnd}-364 order by day desc limit 1)
          ) h order by day,version_id`,
          // The score chart ends on the last observation. Its calendar is
          // independent of traffic activation, settlement and retention.
          sql`select (${observed}-i)::text as day from generate_series(0,89) i
          where ${observed}-i >= (select min(day) from pango_observation_days)
          and not exists(select from pango_observation_days where day=${observed}-i)
          order by 1`,
          sql`select id::text "versionId",version_number "versionNumber",version_tag "versionTag",
 (published_at at time zone 'UTC')::date::text "publishedDay",verification_score score
 from versions where doco_id=${id}::uuid order by created_at desc,id desc limit 50`,
          evidenceQuery(id),
          sql`select c.day::text as day, c.subject_id as "versionId", c.n::int as n,
          case c.metric when 'page_views' then 'pageViews' when 'ai_fetches' then 'aiFetches' else c.metric end as metric
          from (${catalogue}) v join analytics_counters_daily c on c.subject_type='doco_version' and c.subject_id=v.id::text
          where c.day>=${today}-90 and c.day<${today} order by c.day,c.subject_id`,
        ]
      : []),
  ]);
  const [
    [state],
    records,
    totals,
    series,
    years,
    windows,
    snapshots,
    dailySketches,
    versions,
    points,
    missingObservations,
    catalogueVersions,
    evidence,
    versionCounts,
  ] = data as unknown as [
    State[],
    Day[],
    Count[],
    Count[],
    Estimate[],
    Estimate[],
    Snapshot[],
    DailyEstimate[],
    Count[],
    NonNullable<Stats["pangoHistory"]>["points"],
    { day: string }[],
    EvidenceVersion[],
    (EvidenceVersion & {
      title: string;
      totalStamps: number;
      worked: number;
      caveats: number;
      failed: number;
      agent: number;
    })[],
    VersionCount[],
  ];
  if (!state.eligible) return null;
  const { start, end, launch } = state;
  const asOfDay = start && state.frontier && start <= state.frontier ? state.frontier : null;
  const ledger = new Map(records.map((d) => [d.day, d]));
  const days: Day[] = [];
  if (start)
    for (let day = start; asOfDay && day <= asOfDay; day = plusDays(day, 1))
      days.push(
        ledger.get(day) ?? {
          day,
          status: "pending",
          flags: [],
          failed: 0,
          unverified: 0,
          key: null,
        },
      );
  const settled = days.filter((d) => d.status === "settled");
  // Only days through the published frontier belong to lifetime totals.
  // A gap there affects every counter, even if every settled day was healthy.
  const lifetime = new Set(settled.flatMap((d) => d.flags));
  if (settled.length < days.length) lifetime.add("missing_day");
  const flags = [...lifetime].sort();
  const all = counts(scope, totals);
  const sketches = new Map(dailySketches.map((s) => [s.day, s]));
  const dailySeries = Array.from({ length: 90 }, (_, i): DailyPoint => {
    const day = plusDays(end, i - 89),
      entry = ledger.get(day);
    const coverage =
      !start || day < start ? "outside_coverage" : entry?.status === "settled" ? "settled" : "gap";
    const values =
      coverage === "settled"
        ? counts(
            scope,
            series.filter((r) => r.day === day),
          )
        : null;
    return {
      day,
      coverage,
      uniqueReaders: values
        ? dailyReaders(entry, sketches.get(day), values.reads, state.pruned)
        : null,
      degradedClasses: entry?.flags ?? [],
      failedSlots: entry?.failed ?? 0,
      unverifiedSlots: entry?.unverified ?? 0,
      ...(values ?? {
        pageViews: null,
        reads: null,
        aiFetches: null,
        actions: null,
        actionCounts: null,
        ...(scope === "site" ? { searches: null, searchZeros: null } : {}),
        searchImpressions: null,
        searchClicks: null,
      }),
    };
  });
  function window(width: number): UniqueEstimateResult {
    if (!asOfDay || !start) return { status: "unavailable", reason: "not_started" };
    const requested = plusDays(asOfDay, 1 - width),
      jan = asOfDay.slice(0, 4) + "-01-01";
    const from = [requested, jan, start].sort()[2],
      after = state.pruned ? plusDays(state.pruned, 1) : from;
    const yearClamped = requested < jan;
    return estimate(
      windows.find((w) => w.width === width),
      days.filter((d) => d.day >= from && d.day >= after),
      width,
      yearClamped,
      after > from,
    );
  }
  const stats: Stats = {
    schemaVersion: 1,
    scope,
    asOfDay,
    collectionStartDay: start,
    breakdownsStartDay: launch,
    settledDaysTotal: settled.length,
    lostDaysTotal: days.filter((d) => d.status === "lost").length,
    incompleteDaysTotal: days.filter((d) => d.status !== "settled" || d.flags.length).length,
    missingDays90d: dailySeries.filter((p) => p.coverage === "gap").map((p) => p.day),
    totals: {
      ...all,
      status: settled.length ? "published" : "no_settled_days",
      degradedClasses: flags,
    },
    dailySeries,
    uniques: {
      windows: { 7: window(7), 30: window(30), 90: window(90) },
      byYear: [...new Set(days.map((d) => Number(d.day.slice(0, 4))))].map((year) => ({
        year,
        result: estimate(
          years.find((y) => y.year === year),
          days.filter((d) => d.day.startsWith(String(year))),
        ),
      })),
    },
    breakdowns: breakdowns(
      scope,
      state,
      all.reads >= 25 && years.some((y) => !y.broken && Math.round(y.readers) >= 25),
      snapshots,
    ),
  };
  if (scope === "doco") {
    const record = evidence.at(0);
    if (record) {
      const { title, totalStamps, worked, caveats, failed, agent, ...latest } = record;
      stats.evidence = {
        title,
        totalStamps,
        latest,
        versions: catalogueVersions,
        outcomes: { worked, workedWithCaveats: caveats, didNotWork: failed },
        sources: { web: totalStamps - agent, agent },
      };
    }
    const web = partial(flags, "versions"),
      mcp = partial(flags, "mcp");
    stats.dailyVersions = versionSeries(dailySeries, versionCounts);
    stats.byVersionBrowserDegraded = web;
    stats.byVersionMcpDegraded = mcp;
    stats.byVersionDegraded = web || mcp;
    stats.byVersionPolicy = { maxVersions: 50, order: "most_recent_created_at_desc" };
    stats.byVersion = [...new Set(versions.flatMap((v) => (v.id ? [v.id] : [])))].map(
      (versionId) => {
        const { reads, pageViews, aiFetches, actions } = counts(
          scope,
          versions.filter((v) => v.id === versionId),
        );
        return { versionId, reads, pageViews, aiFetches, actions };
      },
    );
    stats.pangoHistory = {
      observedThroughDay: state.observed,
      missingDays: missingObservations.map((p) => p.day),
      points,
    };
  }
  return stats;
}
