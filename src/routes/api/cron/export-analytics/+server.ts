import { error, json } from "@sveltejs/kit";
import { eq, like, sql } from "drizzle-orm";
import type { RequestHandler } from "./$types";
import { cc0ExportDay, exportDaysDue } from "$lib/analytics/rollup-days";
import {
  readExportCursor,
  readFirstRolledDay,
  readLostDay,
  readRollupCursor,
  writeExportCursor,
} from "$lib/server/analytics/rollup-cursor";
import type {
  Cc0CounterRow,
  Cc0DocoUniqueRow,
  Cc0ProjectUniqueRow,
  Cc0SiteUniqueRow,
  Cc0VersionUniqueRow,
} from "$lib/analytics/cc0-export";
import {
  applyCc0Rules,
  CC0_COUNTERS,
  cc0LinesFrom,
  manifestRow,
  objectKeyFor,
  parseCc0,
  publishedRevision,
  refilterCc0,
  serializeCc0,
  stampManifest,
} from "$lib/analytics/cc0-lines";
import { isIsoDay } from "$lib/analytics/partition-util";
import { purgeCacheUrls } from "$lib/sync/cache-purge";
import { r2PublicUrl } from "$lib/sync/r2";
import { REFERRER_HOST_METRIC, withCheckedHost } from "$lib/analytics/buckets";
import { SKETCH_VERSION } from "$lib/analytics/hll";
import { joinKeyParts } from "$lib/analytics/key-separator";
import {
  publishedDocoScope,
  withoutSingleDocoCountries,
} from "$lib/server/analytics/project-scope";
import { perturbedCounterRows } from "$lib/server/analytics/perturb-env";
import { isCronRequest } from "$lib/server/cron-auth";
import { requireEnv } from "$lib/server/env";
import { db } from "$lib/server/db";
import { meta } from "$lib/server/db/schema";

const REISSUE_KEY_PREFIX = "analytics_cc0_reissue:";

/**
 * Days an operator has marked as wrongly published, with the reason they gave.
 *
 * A meta row rather than an endpoint: whoever finds the problem already has database access, and
 * a reissue is rare enough that it does not deserve an authenticated route of its own. The day is
 * the one thing an operator types by hand and it reaches an object key, so anything that is not a
 * canonical `YYYY-MM-DD` is refused here rather than publishing to a key nobody fetches.
 */
async function readPendingReissues(): Promise<{ day: string; reason: string }[]> {
  const rows = await db
    .select({ key: meta.key, value: meta.value })
    .from(meta)
    .where(like(meta.key, `${REISSUE_KEY_PREFIX}%`));
  const pending: { day: string; reason: string }[] = [];
  for (const row of rows) {
    const day = row.key.slice(REISSUE_KEY_PREFIX.length);
    if (isIsoDay(day)) pending.push({ day, reason: row.value });
    else console.error(`Analytics reissue key is not a YYYY-MM-DD day, ignoring: ${row.key}`);
  }
  return pending;
}

export const POST: RequestHandler = async ({ request, platform }) => {
  if (!isCronRequest(request, requireEnv("CRON_SECRET"))) error(401, "unauthorized");
  if (platform === undefined) error(503, "R2 is unavailable");

  // A day may only be built once the rollup has finished it, or a lagging rollup publishes it as
  // empty and every consumer reads a quiet day where there was traffic.
  const cursor = await readRollupCursor();

  // Withdrawals first, and each in its own try: a day that cannot be reissued must not take the
  // rest of the queue, or the day's own export below, with it. The export is the only thing that
  // ever writes a new day, so one bad trigger row would otherwise stop the feed indefinitely.
  const revised: string[] = [];
  for (const pending of await readPendingReissues()) {
    try {
      const outcome = await reissueDay(platform, pending.day, pending.reason);
      if (outcome === "not-published") continue;
      if (outcome === "withdrew") revised.push(pending.day);

      // Purged on both outcomes, because a run that wrote the object and then failed to purge comes
      // back to a day with nothing left to withdraw: purging only on a change would leave the edge
      // serving the old rows with no run that will ever try again. The trigger row is the retry
      // state, so it survives until the edge has actually moved on.
      const purged = await purgeDay(pending.day);

      // Both facts, always, because they are independent and the interesting states are the ones
      // where they disagree. A day that withdrew nothing has to say so even while the purge is
      // failing, or an operator who asked for a reissue the rules do not support is never told the
      // one thing they need to hear.
      if (outcome === "nothing-to-withdraw") {
        console.warn(
          `Analytics reissue of ${pending.day} withdrew nothing, so either a previous run already did it or today's rules agree with what is published.`,
        );
      }
      if (!purged) {
        console.error(
          `Analytics reissue of ${pending.day} could not clear the edge, which will keep serving whatever it held. Its trigger row stays so the next run retries the purge.`,
        );
        continue;
      }
      await db.delete(meta).where(eq(meta.key, `${REISSUE_KEY_PREFIX}${pending.day}`));
    } catch (err) {
      console.error(
        `Analytics reissue of ${pending.day} failed, leaving its trigger row in place: ${err instanceof Error ? err.message : "unknown error"}`,
      );
    }
  }

  const target = cc0ExportDay(new Date());
  const due = exportDaysDue(
    await readExportCursor(),
    await readFirstRolledDay(),
    target,
    cursor,
    MAX_EXPORT_DAYS_PER_TICK,
  );
  const exported: string[] = [];
  for (const day of due.days) {
    // The object itself is the record of publication. A meta row alongside it would be a cache of
    // that fact, and the two disagreeing is the whole hazard: a `put` that succeeds while its row
    // fails leaves a published day looking unpublished, and the next tick rebuilds it from the
    // database at revision 1, silently republishing rows a reissue withdrew in between.
    const published = await platform.env.MEDIA_BUCKET.head(objectKeyFor(day));
    if (published === null) {
      await writeDayExport(platform, day);
      exported.push(day);
    }
    // Moved only once the day is genuinely dealt with, so a throw leaves it for the next tick.
    await writeExportCursor(day);
  }
  return json({ target, exported, waitingForRollup: due.waitingForRollup, revised });
};

/**
 * How many days one tick will publish while catching up.
 *
 * Each day is a full read of the counter tables plus an R2 put, and the feed is hourly, so a bound
 * keeps a long catch-up spread across ticks instead of timing one out and making no progress at all.
 */
const MAX_EXPORT_DAYS_PER_TICK = 5;

/** Withdraws from a published day whatever today's rules would no longer publish. */
async function reissueDay(
  platform: Readonly<App.Platform>,
  day: string,
  reason: string,
): Promise<"withdrew" | "nothing-to-withdraw" | "not-published"> {
  const published = await platform.env.MEDIA_BUCKET.get(objectKeyFor(day));
  if (published === null) {
    console.error(
      `Analytics reissue asked for ${day}, which the export has never written. The export only ever builds the day three days back, so this day will not be published by waiting: delete the trigger row.`,
    );
    return "not-published";
  }
  const stored = new Blob([await published.arrayBuffer()]).stream();
  const asPublished = await new Response(
    stored.pipeThrough(new DecompressionStream("gzip")),
  ).text();
  const lines = parseCc0(asPublished);

  // The country rule is applied here rather than inside `refilterCc0`, because it is the one gate
  // that needs the database and can still be answered: it counts a project's published docos,
  // which no retention window drops.
  const withdrawn = await withoutSingleDocoCountries(refilterCc0(lines), (line) => {
    const row = line.row as Partial<Cc0CounterRow>;
    return {
      subjectType: row.subject_type ?? "",
      subjectId: row.subject_id ?? "",
      metric: line.table === CC0_COUNTERS ? (row.metric ?? "") : "",
    };
  });

  // Content, not row count, and compared before the manifest is restamped so only the rows decide.
  // Every rule here happens to be a filter today, so counts only fall, but a rule that REWROTE a
  // row (renaming a referrer host to the unnamed sentinel, say) would leave the count identical
  // and the day changed, and a count test would call that nothing.
  if (serializeCc0(withdrawn) === asPublished) return "nothing-to-withdraw";

  // The revision this object already carries, not a number kept beside it. A count in the database
  // can disagree with the object it describes, and consumers are told to detect a change by
  // comparing exactly this field, so two different objects under one number is the one thing they
  // cannot see. Carrying it in the object makes that impossible rather than unlikely.
  const revision = publishedRevision(lines) + 1;
  await writeExportObject(
    platform,
    day,
    revision,
    serializeCc0(stampManifest(withdrawn, day, revision, reason)),
  );
  return "withdrew";
}

/** Builds a day's first publication from the database and writes it at that day's stable URL. */
async function writeDayExport(platform: Readonly<App.Platform>, day: string): Promise<string> {
  const [
    counters,
    referrerDayCounts,
    docoUniques,
    versionUniques,
    projectUniques,
    siteUniques,
    pango,
  ] = await Promise.all([
    db.execute(sql`
      SELECT subject_type, subject_id, day::text AS day, metric, bucket, n::text AS n
      FROM analytics_counters WHERE day = ${day}::date
      ORDER BY subject_type, subject_id, metric, bucket
    `),
    // Counted per subject and across every stored day, not just this one. This is the only place
    // the threshold is ever answered: no reissue can re-apply it, so a host published under its
    // own name keeps it.
    db.execute<{ subject_type: string; subject_id: string; bucket: string; days: number }>(sql`
      SELECT subject_type, subject_id, bucket, count(DISTINCT day)::int AS days
      FROM analytics_counters WHERE metric = ${REFERRER_HOST_METRIC}
      GROUP BY subject_type, subject_id, bucket
    `),
    // CARDINALITY ONLY, never the raw sketch. A raw HLL sketch is the register array derived
    // from visitor hashes, and published research (Desfontaines et al., "Cardinality
    // Estimators do not Preserve Privacy") shows it permits membership inference: a holder of
    // the annual HMAC secret could test "did this IP read doco X on day D". Exporting only the
    // count keeps the dump useful for openness with none of that surface, and keeps the
    // manifest's list of what this file is not honest.
    // The current sketch version only, exactly as every read path selects it. A parameter bump
    // leaves both generations on file describing the same readers, so a day re-rolled during the
    // export's own lag would otherwise ship the old generation's cardinality beside the new one:
    // a count the site withholds, published here because the two versions clear the floor
    // separately, and a consumer summing the day double-counts one reader.
    db.execute(sql`
      SELECT doco_id, day::text AS day, sketch_version,
             round(hll_cardinality(sketch))::int AS cardinality
      FROM doco_uniques_daily
      WHERE day = ${day}::date AND sketch_version = ${SKETCH_VERSION}
      ORDER BY doco_id
    `),
    db.execute(sql`
      SELECT doco_id, version_id, day::text AS day, sketch_version,
             round(hll_cardinality(sketch))::int AS cardinality
      FROM doco_version_uniques_daily
      WHERE day = ${day}::date AND sketch_version = ${SKETCH_VERSION}
      ORDER BY doco_id, version_id
    `),
    db.execute(sql`
      SELECT project_id, day::text AS day, sketch_version,
             round(hll_cardinality(sketch))::int AS cardinality
      FROM project_uniques_daily
      WHERE day = ${day}::date AND sketch_version = ${SKETCH_VERSION}
      ORDER BY project_id
    `),
    db.execute(sql`
      SELECT day::text AS day, sketch_version,
             round(hll_cardinality(sketch))::int AS cardinality
      FROM site_uniques_daily
      WHERE day = ${day}::date AND sketch_version = ${SKETCH_VERSION}
    `),
    db.execute(sql`
      SELECT version_id, day::text AS day, score, stamp_count
      FROM pango_history WHERE day = ${day}::date
      ORDER BY version_id
    `),
  ]);

  const referrerDays = new Map(
    referrerDayCounts.rows.map((row) => [
      joinKeyParts(row.subject_type, row.subject_id, row.bucket),
      row.days,
    ]),
  );
  // The host-naming threshold runs only here. It counts days across the whole counter table, which
  // ages out, so a reissue cannot answer it and a host that has earned its name keeps it.
  const published = applyCc0Rules({
    counters: withCheckedHost(
      counters.rows as unknown as Cc0CounterRow[],
      (row) => referrerDays.get(joinKeyParts(row.subject_type, row.subject_id, row.bucket)) ?? 0,
    ),
    docoUniques: docoUniques.rows as unknown as Cc0DocoUniqueRow[],
    versionUniques: versionUniques.rows as unknown as Cc0VersionUniqueRow[],
    projectUniques: projectUniques.rows as unknown as Cc0ProjectUniqueRow[],
    siteUniques: siteUniques.rows as unknown as Cc0SiteUniqueRow[],
    pango: pango.rows,
  });
  const scoped = await withoutSingleDocoCountries(published.counters, (row) => ({
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    metric: row.metric,
  }));

  // Last, after every rule has decided, because the rules read true counts. Here rather than
  // inside `applyCc0Rules`, because a reissue runs that too and would move an already-moved day.
  // Built into the argument rather than assigned onto it: `cc0LinesFrom` takes only rows that have
  // been through this, so leaving it out no longer compiles.
  // A one-doco project's rows are that doco's rows again, in this same object and under this same
  // day. Both draw their offset under the doco, or the pair is two samples of one true count.
  const { soleDoco } = await publishedDocoScope(
    scoped.filter((row) => row.subject_type === "project").map((row) => row.subject_id),
  );
  // An abandoned day still publishes, because the object is the record that the day happened at
  // all. What it must not do is publish as a quiet day.
  const lines = cc0LinesFrom(manifestRow(day, 1, null, await readLostDay(day)), {
    ...published,
    counters: await perturbedCounterRows(scoped, soleDoco),
  });
  await writeExportObject(platform, day, 1, serializeCc0(lines));
  return objectKeyFor(day);
}

/** Writes a day's object at its one address. The caller purges the edge afterwards. */
async function writeExportObject(
  platform: Readonly<App.Platform>,
  day: string,
  revision: number,
  ndjson: string,
): Promise<void> {
  const compressed = new Blob([ndjson]).stream().pipeThrough(new CompressionStream("gzip"));
  const compressedBytes = await new Response(compressed).arrayBuffer();
  await platform.env.MEDIA_BUCKET.put(objectKeyFor(day), compressedBytes, {
    // The address is reused when a day is withdrawn from, so a reader must ask before reusing
    // their copy: a plain `max-age` would leave browsers and proxies serving withdrawn rows where
    // no purge of ours reaches. `s-maxage` still lets the edge hold it, and the caller purges.
    httpMetadata: {
      contentType: "application/x-ndjson",
      contentEncoding: "gzip",
      cacheControl: "public, max-age=0, s-maxage=31536000, must-revalidate",
    },
    customMetadata: { license: "CC0-1.0", date: day, revision: String(revision) },
  });
}

/**
 * Clears the edge of a day, and says whether it actually did.
 *
 * A withdrawal is not done until readers stop being served what it withdrew, and `s-maxage` holds
 * the object at the edge for a year, so a purge nobody checked is a withdrawal nobody performed.
 * Unconfigured counts as failed here: it is a true statement about this day.
 */
async function purgeDay(day: string): Promise<boolean> {
  return await purgeCacheUrls([r2PublicUrl(objectKeyFor(day))]);
}
