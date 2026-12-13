import { sql, eq, getTableColumns, type SQL } from "drizzle-orm";
import { Retry, type Tx } from "./db";
import { analyticsFlushProgress as progress } from "../db/schema/analytics";
import { bytes, int, text, type Row } from "./accumulator/storage";
import { validateSketch } from "./accumulator/hll";
import { publishBreakdowns } from "./breakdowns";
import { plusDays, validDay } from "./accumulator/storage";
import { clearStage, metadata, storeMeta, type Metadata } from "./metadata";

export type Stage = typeof progress.$inferSelect;

export async function stagePage(
  tx: Tx,
  day: string,
  seal: string,
  kind: "counters" | "hll",
  rows: Row[],
): Promise<void> {
  if (!rows.length) return;
  const column = (name: string): string[] => rows.map((r) => text(r[name]));
  if (kind === "counters") {
    await tx.execute(sql`insert into analytics_flush_counters_stage(day,seal_id,class,subject_type,subject_id,metric,bucket,n)
   select ${day},${seal},v.* from unnest(${sql.param(column("class"))}::text[],${sql.param(column("subject_type"))}::text[],
   ${sql.param(column("subject_id"))}::text[],${sql.param(column("metric"))}::text[],${sql.param(column("bucket"))}::text[],${sql.param(rows.map((r) => int(r.n)))}::bigint[]) v`);
    return;
  }
  const sketches = rows.map((r) => {
    const blob = bytes(r.sketch);
    validateSketch(blob, text(r.key_id));
    return Buffer.from(blob);
  });
  await tx.execute(sql`insert into analytics_flush_hll_stage(day,seal_id,scope,subject_id,key_id,sketch)
 select ${day},${seal},scope,subject_id,key_id,coalesce((
 select hll_add_agg((idx::bigint | (1::bigint << (10 + rank)))::hll_hashval,11,5,0,1)
 from (select case when sparse then get_byte(blob,i)*256+get_byte(blob,i+1) else i-1 end idx,
 get_byte(blob,case when sparse then i+2 else i end) as rank
 from (select get_byte(blob,0)=1 sparse) t
 cross join lateral generate_series(1,length(blob)-1,case when sparse then 3 else 1 end) i) regs
 where rank>0),hll_empty(11,5,0,1))
 from unnest(${sql.param(column("scope"))}::text[],${sql.param(column("subject_id"))}::text[],${sql.param(column("key_id"))}::text[],${sql.param(sketches)}::bytea[]) v(scope,subject_id,key_id,blob)`);
}
export function coverage(
  stage: Pick<
    Stage,
    | "canarySlotsLo"
    | "canarySlotsHi"
    | "browserIngestSlotsLo"
    | "browserIngestSlotsHi"
    | "ingestSlotsLo"
    | "ingestSlotsHi"
    | "cappedClasses"
  >,
  outcomes: Map<number, string>,
): { lost: boolean; degraded: string[]; failed: number; unverified: number } {
  const canary = stage.canarySlotsLo | (stage.canarySlotsHi << 48n);
  const any = canary | stage.ingestSlotsLo | (stage.ingestSlotsHi << 48n);
  const browser = canary | stage.browserIngestSlotsLo | (stage.browserIngestSlotsHi << 48n);
  let site = 0,
    web = 0,
    unverified = 0,
    run = 0,
    longest = 0;
  for (let i = 0; i < 96; i++) {
    const bit = 1n << BigInt(i),
      outcome = outcomes.get(i);
    if (!(any & bit) && (outcome === "disabled" || outcome === "do_not_activated")) {
      site++;
      run++;
      longest = Math.max(run, longest);
      continue;
    }
    run = 0;
    if (outcome === "token_secret_unconfigured" && !(browser & bit)) web++;
    else if (!(any & bit)) unverified++;
  }
  const degraded = [...stage.cappedClasses];
  if (site) degraded.push("partial_ingest_outage");
  if (web) degraded.push("browser_ingest_unhealthy");
  if (unverified >= 8) degraded.push("ingest_unverified");
  return { lost: longest >= 8 || site >= 48, degraded, failed: site + web, unverified };
}

export async function promote(
  tx: Tx,
  day: string,
  seal: string,
  key: string | null,
): Promise<void> {
  const year = Number(day.slice(0, 4));
  // Freeze public eligibility once. Keep each bulk insert within the
  // per-statement budget and discard the private snapshot at commit.
  // Resolve attachments before matching latest versions. The planner can
  // severely underestimate that match and repeat the source checks per doco.
  await tx.execute(sql`CREATE TEMP TABLE analytics_eligible ON COMMIT DROP AS
    WITH attached AS MATERIALIZED (
 SELECT d.id,d.latest_published_version_id FROM docos d
 JOIN git_sources gs ON gs.id=d.git_source_id AND gs.project_id=d.project_id
 JOIN projects p ON p.id=d.project_id
 WHERE d.path_in_source IS NOT NULL AND d.latest_published_version_id IS NOT NULL
), eligible_docs AS (
 SELECT d.id FROM attached d
 JOIN versions lv ON lv.id=d.latest_published_version_id AND lv.doco_id=d.id
), staged_versions AS MATERIALIZED (
   SELECT DISTINCT subject_id FROM analytics_flush_counters_stage
   WHERE day=${day} AND seal_id=${seal} AND subject_type='doco_version'
), active_versions AS MATERIALIZED (
 SELECT v.id,v.doco_id FROM versions v JOIN staged_versions s ON s.subject_id=v.id::text
), subjects(kind,id) AS (
 SELECT 'site','' UNION ALL
 SELECT 'project',p.id::text FROM projects p WHERE EXISTS(SELECT FROM git_sources gs WHERE gs.project_id=p.id)
 UNION ALL SELECT 'doco',id::text FROM eligible_docs
 UNION ALL SELECT 'doco_version',v.id::text FROM active_versions v JOIN eligible_docs d ON d.id=v.doco_id
 WHERE EXISTS (SELECT FROM staged_versions)
) SELECT * FROM subjects`);
  // Share the eligible counters across both writes. Only daily version rows
  // collapse action buckets and apply the 25-event publication threshold.
  await tx.execute(sql`with eligible as (
      select s.subject_type,s.subject_id,s.metric,s.bucket,s.n from analytics_flush_counters_stage s
      join pg_temp.analytics_eligible a on a.kind=s.subject_type and a.id=s.subject_id
      where day=${day} and seal_id=${seal} order by 1,2,3,4
    ), daily as (
      insert into analytics_counters_daily(subject_type,subject_id,metric,bucket,n,day)
      select *,${day}::date from eligible where subject_type<>'doco_version'
      union all
      select subject_type,subject_id,metric,'',sum(n)::bigint,${day}::date from eligible
      where subject_type='doco_version' group by 1,2,3 having sum(n)>=25
    ) insert into analytics_totals(subject_type,subject_id,metric,bucket,n)
    select * from eligible on conflict(subject_type,subject_id,metric,bucket)
    do update set n=analytics_totals.n+excluded.n`);
  // Temp tables have no autoanalysis. Supply planner statistics before
  // matching reader sketches and breakdowns against the frozen subjects.
  await tx.execute(sql`analyze pg_temp.analytics_eligible`);
  if (key !== null)
    await tx.execute(sql`with continuity as (
    insert into analytics_years(year,key_id,continuity_broken)
    select ${year},${key},${key === "mixed"} where ${key}::text is not null
    on conflict(year) do update set continuity_broken=analytics_years.continuity_broken
      OR excluded.continuity_broken OR analytics_years.key_id<>excluded.key_id, updated_at=now()
  ) insert into analytics_uniques_daily(scope,subject_id,day,key_id,sketch)
    select s.scope,s.subject_id,s.day,s.key_id,s.sketch from analytics_flush_hll_stage s
    join pg_temp.analytics_eligible a on a.kind=s.scope and a.id=s.subject_id and a.kind<>'doco_version'
    where day=${day} and seal_id=${seal} and s.scope in ('site','project','doco') order by 1,2`);
  await tx.execute(sql`with sketches as (
 select scope,subject_id,sketch from analytics_uniques_daily where day=${day} and exists(select from analytics_years where year=${year} and not continuity_broken)
 ), counts as (select subject_type as scope,subject_id,n from analytics_counters_daily where day=${day} and subject_type<>'doco_version' and metric='reads' and bucket='')
 insert into analytics_uniques_yearly(scope,subject_id,year,sketch,reads)
 select scope,subject_id,${year},coalesce(sketch,hll_empty(11,5,0,1)),coalesce(n,0)
 from sketches full outer join counts using(scope,subject_id) order by 1,2
 on conflict(scope,subject_id,year,sketch_version) do update set
 reads=analytics_uniques_yearly.reads+excluded.reads,sketch=hll_union(analytics_uniques_yearly.sketch,excluded.sketch)`);
}

export { Retry };
function firstUnfinished(start: string): SQL<string> {
  return sql<string>`coalesce(
 (select min(${start}::date+i) from generate_series(0,(clock_timestamp() at time zone 'UTC')::date-${start}::date) i
 where not exists(select from analytics_days where day=${start}::date+i and status in ('lost','settled'))),greatest(${start}::date,(clock_timestamp() at time zone 'UTC')::date+1))::text`;
}
export async function frontier(tx: Tx, start: string): Promise<string> {
  const [row] = (await tx.execute<{ day: string }>(sql`select ${firstUnfinished(start)} as day`))
    .rows;
  return row.day;
}

interface Candidate {
  day: string;
  first: string;
  epoch: string;
  generation: string;
  pin: string;
}

function checkCandidate(m: Metadata, { epoch, first, generation, pin }: Candidate): void {
  if (
    m.analytics_recovery_hold ||
    m.analytics_wipe_paused === "true" ||
    m.analytics_epoch !== epoch ||
    m.analytics_start_day !== first ||
    m.analytics_do_generation_id !== generation ||
    m.analytics_do_object_id_hex !== pin
  )
    throw new Retry();
}

async function markCompleteStage(
  tx: Tx,
  day: string,
  generation: string,
  observedSeal?: string,
): Promise<boolean> {
  const stage = (await tx.select().from(progress).where(eq(progress.day, day)).for("update")).at(0);
  if (stage?.generationId !== generation || !stage.countersDone || !stage.hllDone) return false;
  if (observedSeal !== undefined && (stage.sealId !== observedSeal || !stage.expectedBreakdownRows))
    throw new Retry();
  // Do not invalidate a racing wiped promotion a second time.
  if (!stage.wipeConfirmed) {
    await tx.execute(sql`update analytics_flush_progress set wipe_confirmed=true
     where day=${day} and generation_id=${generation} and seal_id=${stage.sealId}`);
  }
  return true;
}

// Both seal RPCs report a generation-wide mismatch. Decide from the day as
// it stands under the frontier lock, never from the pre-RPC cursor. Only a
// failed breakdown read is bound to a specific previously observed seal.
export async function confirmWipe(
  tx: Tx,
  candidate: Candidate,
  observedSeal?: string,
): Promise<"staged" | "terminal" | "partial"> {
  const { day, first, generation } = candidate;
  checkCandidate(await metadata(tx), candidate);
  const pending = await frontier(tx, first);
  if (pending < day) throw new Retry();
  if (pending === day) {
    if (await markCompleteStage(tx, day, generation, observedSeal)) return "staged";
    if (observedSeal === undefined) {
      await storeMeta(tx, { analytics_wipe_paused: "true" });
      return "partial";
    }
  }
  // Publication won. An initial seal has no seal ID, so require the original
  // terminal day and generation. Never retire an ACK for the new frontier.
  const match =
    observedSeal === undefined ? sql`do_seal_id is not null` : sql`do_seal_id=${observedSeal}`;
  const terminal = await tx.execute(sql`update analytics_days set do_acked=true
   where day=${day} and do_generation_id=${generation} and ${match}
   and status in ('settled','lost') returning day`);
  if (!terminal.rows.length) throw new Retry();
  // A backlog may already have a new complete day in this same wiped
  // generation. Preserve it using its own locked seal before pausing.
  if (pending > day && (await markCompleteStage(tx, pending, generation))) return "terminal";
  await storeMeta(tx, { analytics_wipe_paused: "true" });
  return "terminal";
}

const stageOutcomes = sql<
  [number, string][]
>`(select coalesce(jsonb_agg(jsonb_build_array(slot_index,outcome)),'[]'::jsonb)
  from analytics_canary_failures where day=analytics_flush_progress.day
  and do_generation_id=analytics_flush_progress.generation_id)`;

// Under the frontier lock, freeze the sealed bitmaps' coverage decision
// before deleting the raw evidence. It lives and dies with this stage.
// Updating the progress row also invalidates any racing private promotion.
export async function pruneAnalyticsDays(tx: Tx, today: string): Promise<void> {
  const expiring = await tx
    .select({ ...getTableColumns(progress), outcomes: stageOutcomes })
    .from(progress)
    .where(sql`day<${today}::date-90 and retained_coverage is null`);
  for (const stage of expiring) {
    await tx
      .update(progress)
      .set({ retainedCoverage: coverage(stage, new Map(stage.outcomes)) })
      .where(eq(progress.day, stage.day));
  }
  await tx.execute(sql`delete from analytics_counters_daily where day<${today}::date-395`);
  await tx.execute(sql`delete from analytics_uniques_daily where day<${today}::date-90`);
  await tx.execute(sql`delete from analytics_canary_failures where day<${today}::date-90`);
  await storeMeta(tx, { uniques_pruned_through_day: plusDays(today, -91) });
}

async function inspect(
  tx: Tx,
  candidate: Candidate,
  lock: boolean,
): Promise<{
  stage: Stage & { revision: string };
  launch: string;
  actual: { c: number; h: number; key: string | null };
  quality: ReturnType<typeof coverage>;
  today: string;
  valid: boolean;
}> {
  const { day, first, generation } = candidate;
  // Fetch the immutable progress row and the publication checks in one
  // snapshot on each side of the lock. Qualify the outer seal explicitly
  // so a nested staging query cannot bind it to its own seal_id column.
  const query = tx
    .select({
      ...getTableColumns(progress),
      revision: sql<string>`xmin::text`,
      firstUnfinished: firstUnfinished(first),
      meta: sql<Metadata>`(select coalesce(jsonb_object_agg(key,value),'{}'::jsonb) from meta
      where starts_with(key,'analytics_') or starts_with(key,'breakdowns_'))`,
      c: sql<number>`(select count(*)::int from analytics_flush_counters_stage
      where day=${day} and seal_id=analytics_flush_progress.seal_id)`,
      sketches: sql<{
        h: number;
        key: string | null;
      }>`(select jsonb_build_object('h',count(*),'key',
      case when min(key_id)=max(key_id) then min(key_id) when count(*)>0 then 'mixed' end)
      from analytics_flush_hll_stage where day=${day} and seal_id=analytics_flush_progress.seal_id)`,
      outcomes: stageOutcomes,
      today: sql<string>`(statement_timestamp() at time zone 'UTC')::date::text`,
    })
    .from(progress)
    .where(eq(progress.day, day));
  const result = (await (lock ? query.for("update") : query)).at(0);
  if (!result) throw new Retry();
  const { meta: m, firstUnfinished: pending, c, sketches, outcomes, today, ...stage } = result;
  checkCandidate(m, candidate);
  if (!stage.countersDone || !stage.hllDone || stage.generationId !== generation || pending !== day)
    throw new Retry();
  if (
    m.breakdowns_publish_enabled !== "true" ||
    !m.breakdowns_start_day ||
    !validDay(m.breakdowns_start_day) ||
    m.breakdowns_start_day < first ||
    (day < m.breakdowns_start_day && stage.expectedBreakdownRows > 0)
  ) {
    console.error("breakdowns_config_mismatch");
    throw new Retry();
  }
  const actual = { c, ...sketches };
  const quality = stage.retainedCoverage ?? coverage(stage, new Map(outcomes));
  return {
    stage,
    actual,
    launch: m.breakdowns_start_day,
    quality,
    today,
    valid: actual.c === stage.expectedCounterRows && actual.h === stage.expectedHllRows,
  };
}

export type StagedBreakdowns =
  | { seal: string; rows: Row[]; reason?: never }
  | { seal: string; rows: null; reason: "generation_mismatch" | "pruned_expired" };

// The completed stage is immutable. Only the finalizer may write terminal
// state or remove staging. A failed check aborts every speculative write.
export async function prepareSettlement(
  tx: Tx,
  candidate: Candidate,
  breakdowns?: StagedBreakdowns,
): Promise<() => Promise<Stage | undefined>> {
  const before = await inspect(tx, candidate, false);
  const { day } = candidate;
  const count = before.stage.expectedBreakdownRows;
  // A wipe must match this exact stage even when the day will be lost.
  if (breakdowns && breakdowns.seal !== before.stage.sealId) throw new Retry();
  const wiped = breakdowns?.reason === "generation_mismatch";
  if (before.stage.wipeConfirmed && !wiped) throw new Retry();
  if (wiped && !count && !before.stage.wipeConfirmed) throw new Retry();
  if (before.valid && !before.quality.lost) {
    if (!breakdowns && count) throw new Retry();
    if (breakdowns?.rows && breakdowns.rows.length !== count)
      throw Error("breakdown_count_mismatch");
    await promote(tx, day, before.stage.sealId, before.actual.key);
    if (breakdowns?.rows)
      await publishBreakdowns(
        tx,
        day,
        before.stage.sealId,
        breakdowns.rows,
        before.quality.degraded,
        before.actual.key === "mixed",
      );
    // Annual and lifetime aggregates consume the private daily rows first.
    // Never publish daily rows beyond retention, even on the first tick back.
    if (day < plusDays(before.today, -90))
      await tx.execute(sql`delete from analytics_uniques_daily where day=${day}`);
    if (day < plusDays(before.today, -395))
      await tx.execute(sql`delete from analytics_counters_daily where day=${day}`);
  }
  return async () => {
    const { stage, actual, quality, valid, today, launch } = await inspect(tx, candidate, true);
    const { sealId: seal, generationId } = stage;
    if (
      launch !== before.launch ||
      today !== before.today ||
      stage.revision !== before.stage.revision ||
      stage.wipeConfirmed !== before.stage.wipeConfirmed ||
      seal !== before.stage.sealId ||
      valid !== before.valid ||
      actual.key !== before.actual.key ||
      quality.lost !== before.quality.lost ||
      // Late canary failures can veto a cohort without making the day lost.
      quality.degraded.length !== before.quality.degraded.length ||
      quality.degraded.some((flag, i) => flag !== before.quality.degraded[i])
    )
      throw new Retry();
    if (actual.c !== stage.expectedCounterRows || actual.h !== stage.expectedHllRows) {
      if (wiped) await storeMeta(tx, { analytics_wipe_paused: "true" });
      await clearStage(tx, day);
      await tx.execute(sql`insert into analytics_days(day,status,attempts,last_error_code) values(${day},'pending',1,'stage_count_mismatch')
 on conflict(day) do update set attempts=least(32767,analytics_days.attempts+1),last_error_code=excluded.last_error_code where analytics_days.status='pending'`);
      return;
    }
    if (!quality.lost && count && breakdowns?.rows === null)
      quality.degraded.push("breakdowns_pruned_before_commit");
    const terminal =
      await tx.execute(sql`insert into analytics_days(day,status,applied_to_totals,do_acked,do_generation_id,do_seal_id,sketch_key_id,degraded_classes,unverified_slots,failed_slots,last_error_code)
 values(${day},${quality.lost ? "lost" : "settled"},${!quality.lost},${wiped},${generationId},${seal},${actual.key},${sql.param(quality.degraded)}::text[],${quality.unverified},${quality.failed},${quality.lost ? "ingest_unhealthy" : null})
 on conflict(day) do update set status=excluded.status,applied_to_totals=excluded.applied_to_totals,do_acked=excluded.do_acked,do_generation_id=excluded.do_generation_id,do_seal_id=excluded.do_seal_id,sketch_key_id=excluded.sketch_key_id,degraded_classes=excluded.degraded_classes,unverified_slots=excluded.unverified_slots,failed_slots=excluded.failed_slots,last_error_code=excluded.last_error_code,updated_at=now() where analytics_days.status='pending' returning day`);
    if (!terminal.rows.length) throw new Retry();
    if (wiped) await storeMeta(tx, { analytics_wipe_paused: "true" });
    await clearStage(tx, day);
    return stage;
  };
}
