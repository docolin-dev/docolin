import { sql } from "drizzle-orm";
import type { Tx } from "./db";
import { text, int, type Row } from "./accumulator/storage";
import { cohorts, metrics, quantize } from "../../stats/quantize";
import { skipCohort } from "../../stats/degradation";
import type { BreakdownKey } from "../../stats/types";

interface Eligible extends Record<string, unknown> {
  subject_type: string;
  subject_id: string;
  metric: BreakdownKey;
  raw: Record<string, number>;
  bound: string;
}
export async function publishBreakdowns(
  tx: Tx,
  day: string,
  seal: string,
  rows: Row[],
  degraded: string[],
  mixed: boolean,
): Promise<void> {
  if (!rows.length) return;
  // Send each repeated label once. Keep raw bucket rows in bind parameters
  // only, including when there are enough to fill the entire breakdown budget.
  const types: string[] = [],
    names: string[] = [],
    buckets: string[] = [];
  const lookup = new Map<string, number>();
  const labels = rows.map((r) => {
    const type = text(r.subject_type),
      name = text(r.metric),
      bucket = text(r.bucket);
    const key = JSON.stringify([type, name, bucket]);
    const known = lookup.get(key);
    if (known !== undefined) return known;
    const index = types.push(type);
    names.push(name);
    buckets.push(bucket);
    lookup.set(key, index);
    return index;
  });
  const incoming = sql`select (${sql.param(types)}::text[])[label] subject_type,subject_id,
    (${sql.param(names)}::text[])[label] metric,(${sql.param(buckets)}::text[])[label] bucket,n
    from unnest(${sql.param(labels)}::int[],${sql.param(rows.map((r) => text(r.subject_id)))}::text[],
        ${sql.param(rows.map((r) => int(r.n)))}::bigint[]) v(label,subject_id,n)`;
  const allowed = mixed ? [] : metrics.filter((m) => !skipCohort(degraded, m));
  // Probe the unique stage key for each contributing cohort. Keep the lookup
  // correlated even when PostgreSQL estimates just one sketch for the seal.
  const advanced = await tx.execute<{
    subject_type: string;
    subject_id: string;
    metric: string;
  }>(sql`with incoming as (${incoming}),
 eligible as materialized (
 select i.* from incoming i join pg_temp.analytics_eligible a on a.kind=i.subject_type and a.id=i.subject_id
 where a.kind in ('site','project','doco')
 ), bound as (
 select subject_type,subject_id,metric,sum(n) n from incoming where metric in ('scroll_depth','read_time','referrer_category') group by 1,2,3
 union all select subject_type,subject_id,metric,n from analytics_flush_counters_stage
 where day=${day} and seal_id=${seal} and class='search' and metric='search_click'
), updated as (
 insert into analytics_dominance_bounds(subject_type,subject_id,doco_id,project_id,metric,n)
 select b.subject_type,coalesce(d.id,p.id),d.id,p.id,b.metric,b.n::bigint from bound b
 left join docos d on b.subject_type='doco' and d.id=nullif(b.subject_id,'')::uuid
 left join projects p on b.subject_type='project' and p.id=nullif(b.subject_id,'')::uuid
 where d.id is not null or p.id is not null
 on conflict(subject_type,subject_id,metric) do update set n=analytics_dominance_bounds.n+excluded.n
), totals as (
insert into analytics_totals(subject_type,subject_id,metric,bucket,n)
select * from eligible
on conflict(subject_type,subject_id,metric,bucket) do update set n=analytics_totals.n+excluded.n
), increments as (
 select subject_type,subject_id,metric,sum(n)::bigint n,subject_type||'_'||c.suffix scope from eligible
 join unnest(${sql.param(allowed)}::text[],${sql.param(allowed.map((m) => cohorts[m]))}::text[]) c(metric,suffix) using(metric)
 group by 1,2,3,c.suffix
), advanced as (
 insert into analytics_breakdown_snapshots as old(subject_type,subject_id,metric,cohort_events,cohort_key_id,cohort_sketch)
 select i.subject_type,i.subject_id,i.metric,i.n,s.key_id,coalesce(s.sketch,hll_empty(11,5,0,1)) from increments i
 left join lateral (
   select key_id,sketch from analytics_flush_hll_stage
   where day=${day} and seal_id=${seal} and scope=i.scope and subject_id=i.subject_id
   limit 1
 ) s on true
 on conflict(subject_type,subject_id,metric) do update set
 cohort_events=excluded.cohort_events+case when old.cohort_key_id<>excluded.cohort_key_id then 0 else old.cohort_events end,
 cohort_sketch=case when old.cohort_key_id<>excluded.cohort_key_id then excluded.cohort_sketch else hll_union(old.cohort_sketch,excluded.cohort_sketch) end,
 cohort_key_id=coalesce(excluded.cohort_key_id,old.cohort_key_id)
 returning *
), ready as (
 select s.subject_type,s.subject_id,s.metric from advanced s
 join analytics_totals r on r.subject_type=s.subject_type and r.subject_id=s.subject_id and r.metric='reads' and r.bucket='' and r.n>=25
 where s.cohort_events>=25 and round(hll_cardinality(s.cohort_sketch))>=25
 and exists(select from analytics_uniques_yearly u join analytics_years y using(year)
 where u.scope=s.subject_type and u.subject_id=s.subject_id and not y.continuity_broken and round(hll_cardinality(u.sketch))>=25)
) select * from ready`);
  // Read totals and bounds in a subsequent statement so the current day's
  // writes are visible. Only subjects crossing a cohort gate make this trip.
  if (!advanced.rows.length) return;
  const candidates = await tx.execute<Eligible>(sql`with ready as (
    select * from jsonb_to_recordset(${JSON.stringify(advanced.rows)}::jsonb) as r(subject_type text,subject_id text,metric text)
), bounds as (
 select 'project' kind,d.project_id::text id,b.metric,max(b.n) n from analytics_dominance_bounds b join docos d on d.id=b.doco_id
 where exists(select from ready where subject_type='project') group by 2,3
 union all select 'site','',metric,max(n) from analytics_dominance_bounds
 where exists(select from ready where subject_type='site') group by 3
)
select r.subject_type,r.subject_id,r.metric,jsonb_object_agg(t.bucket,t.n) raw,coalesce(max(b.n),0)::text bound
from ready r join analytics_totals t using(subject_type,subject_id,metric)
left join bounds b on b.kind=r.subject_type and b.id=r.subject_id and b.metric=case when r.metric='search_click.rank' then 'search_click' else r.metric end
group by 1,2,3 order by 1,2,3`);
  const updates = candidates.rows.flatMap((r) => {
    const payload = quantize(r.metric, r.raw, Number(r.bound));
    return payload
      ? [
          {
            kind: r.subject_type,
            id: r.subject_id,
            metric: r.metric,
            payload,
            total: Object.values(r.raw).reduce((a, b) => a + b, 0),
          },
        ]
      : [];
  });
  if (updates.length)
    await tx.execute(sql`update analytics_breakdown_snapshots s set
 published_as_of_day=${day},raw_total_at_publish=v.total,published_json=v.payload,cohort_events=0,cohort_sketch=hll_empty(11,5,0,1)
 from jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) v(kind text,id text,metric text,payload jsonb,total bigint)
 where s.subject_type=v.kind and s.subject_id=v.id and s.metric=v.metric and s.published_json is distinct from v.payload`);
}
