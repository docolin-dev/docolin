import { isExportEtag } from "./identifiers";
import type { R2Conditional, R2Object } from "@cloudflare/workers-types";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { env } from "$env/dynamic/private";
import { purgeCacheUrls } from "../../sync/cache-purge";
import { endpoint } from "./context";
import { withBoundedAnalyticsTx, withBoundedAnalyticsRead, type Tx } from "./db";
import { Failure } from "./types";

const request = z.union([
  z.strictObject({ day: z.iso.date().optional() }),
  z.strictObject({
    day: z.iso.date(),
    revision: z.uuid(),
    oldEtag: z.string().refine(isExportEtag),
  }),
]);
type Command = z.infer<typeof request>;
export async function exportData(tx: Tx, day: string, revision?: string): Promise<string> {
  // One snapshot. Select only public fields, never raw sketches, buckets for
  // private breakdowns, staging rows, internal IDs for recovery or failure text.
  const today = sql`(now() at time zone 'UTC')::date`;
  const allowed = sql`exists(select from meta where key='breakdowns_start_day' and value::date <= ${today}-14)
 and not exists(select from meta where key='analytics_recovery_hold' or key='analytics_wipe_paused' and value='true')
 and not exists(select from analytics_flush_progress where wipe_confirmed)`;
  // A new revision must change the object bytes even when the visible rows
  // are identical. A delayed conditional PUT then cannot match twice.
  const revisionField = revision ? sql`'revision',${revision}::text,` : sql.empty();
  const result = await tx.execute<{ payload: string | null }>(sql`with eligible as materialized (
 select d.id from docos d join git_sources g on g.id=d.git_source_id and g.project_id=d.project_id
 join versions v on v.id=d.latest_published_version_id and v.doco_id=d.id where d.path_in_source is not null
 ), catalogue as (
 select v.id from eligible e cross join lateral (select id from versions where doco_id=e.id order by created_at desc,id desc limit 50) v
 ), published as (
 select subject_type,subject_id,metric,bucket,n from analytics_counters_daily c
 where c.day=${day} and metric in ('reads','page_views','ai_fetches','actions','search_run','search_zero','search_impression','search_click')
 and (subject_type='site' or (subject_type='project' and subject_id in(select project_id::text from git_sources)) or (subject_type='doco' and subject_id in(select id::text from eligible)))
 ), history as (
 select version_id,score,stamp_count from pango_history join catalogue on catalogue.id=version_id where day=${day}
 )
 select json_build_object('schemaVersion',1,'license','CC0-1.0','day',day,${revisionField}
 'coverage',json_build_object('status',status,'degradedClasses',degraded_classes,'failedSlots',failed_slots,'unverifiedSlots',unverified_slots,'pangoObserved',exists(select from pango_observation_days where day=${day})),
 'counters',coalesce((select json_agg(p order by subject_type,subject_id,metric,bucket) from published p),'[]'),
 'pangoHistory',coalesce((select json_agg(h order by version_id) from history h),'[]'))::text payload
 from analytics_days where day=${day} and status in ('settled','lost') and day between ${today}-90 and ${today}-1 and ${allowed}
 union all
 select json_build_object('schemaVersion',1,'license','CC0-1.0','day',${day}::date,
 'revision',${revision ?? null}::text,'withdrawn',true,'counters','[]'::json,'pangoHistory','[]'::json)::text
 where ${!!revision}::boolean and ${day}::date < ${today}-90 and ${allowed}`);
  const payload = result.rows[0]?.payload;
  if (!payload) throw new Failure("day_unavailable");
  return payload;
}
export const exportDay = endpoint(
  async (r): Promise<Command> => {
    const input = request.safeParse(await r.json().catch(() => null));
    if (!input.success) throw new Failure("invalid_export", 400);
    return input.data;
  },
  async ({ target, id, pin }, command, event) => {
    const bucket = event.platform?.env.MEDIA_BUCKET;
    if (
      env.ANALYTICS_EXPORT_ENABLED !== "true" ||
      !bucket ||
      id !== pin ||
      env.R2_PUBLIC_BASE !== "https://media.docolin.com"
    )
      throw new Failure("export_disabled", 404);
    const day = command.day ?? new Date(Date.now() - 172800000).toISOString().slice(0, 10);
    const key = "analytics/v1/" + day + ".json",
      url = env.R2_PUBLIC_BASE + "/" + key;
    const revision = "revision" in command ? command.revision : "initial";
    const marker = "analytics_export_purge_" + day;
    const previous = await bucket.head(key);
    if (revision === "initial" && previous) return { status: "exists", day };
    const put = (data: string, onlyIf: R2Conditional): Promise<R2Object | null> =>
      bucket.put(key, data, {
        onlyIf,
        customMetadata: { revision },
        httpMetadata: {
          contentType: "application/json",
          cacheControl: "public, max-age=0, s-maxage=900",
        },
      });
    if (!("revision" in command)) {
      const data = await withBoundedAnalyticsRead(target, (tx) => exportData(tx, day));
      if (!(await put(data, { etagDoesNotMatch: "*" }))) throw new Failure("revision_conflict");
      return { status: "published", url, revision };
    }

    const { oldEtag } = command;
    const reservation = revision + ":" + oldEtag;
    const release = (): Promise<void> =>
      withBoundedAnalyticsTx(target, async (tx) => {
        await tx.execute(sql`delete from meta where key=${marker} and value=${reservation}`);
      });
    // Only release an unused reservation once its precondition cannot match
    // anymore. A timed out PUT could otherwise still arrive after a purge.
    async function conflict(): Promise<never> {
      await release();
      throw new Failure("revision_conflict");
    }
    const alreadyWritten = previous?.customMetadata?.revision === revision;
    if (!previous || (!alreadyWritten && previous.etag !== oldEtag)) return conflict();
    const data = alreadyWritten
      ? null
      : await withBoundedAnalyticsRead(target, (tx) => exportData(tx, day, revision));
    await withBoundedAnalyticsTx(target, async (tx) => {
      const result = await tx.execute(
        sql`insert into meta(key,value) values(${marker},${reservation}) on conflict(key) do update set value=excluded.value where meta.value=excluded.value returning key`,
      );
      if (!result.rows.length) throw new Failure("purge_pending");
    });
    const current = await bucket.head(key);
    if (current?.customMetadata?.revision !== revision) {
      if (current?.etag !== oldEtag || data === null) return conflict();
      if (!(await put(data, { etagMatches: oldEtag }))) {
        const latest = await bucket.head(key);
        if (latest?.customMetadata?.revision !== revision) {
          if (latest?.etag === oldEtag) throw new Failure("purge_pending", 503);
          return conflict();
        }
      }
    }
    if (!(await purgeCacheUrls([url]))) throw new Failure("purge_pending", 503);
    await release();
    return { status: "published", url, revision };
  },
);
