import { error, json } from "@sveltejs/kit";
import { eq, sql } from "drizzle-orm";
import type { RequestHandler } from "./$types";
import { addUtcDays, completedUtcDay } from "$lib/analytics/rollup-days";
import {
  filterCc0Counters,
  filterCc0DocoUniques,
  filterCc0ProjectUniques,
  filterCc0SiteUniques,
  filterCc0VersionUniques,
  type Cc0CounterRow,
  type Cc0DocoUniqueRow,
  type Cc0ProjectUniqueRow,
  type Cc0SiteUniqueRow,
  type Cc0VersionUniqueRow,
} from "$lib/analytics/cc0-export";
import { BREAKDOWN_K } from "$lib/analytics/subject-stats";
import { requireEnv } from "$lib/server/env";
import { db } from "$lib/server/db";
import { meta } from "$lib/server/db/schema";

function line(table: string, row: unknown): string {
  return `${JSON.stringify({ table, row })}\n`;
}

export const POST: RequestHandler = async ({ request, platform }) => {
  if (request.headers.get("authorization") !== `Bearer ${requireEnv("CRON_SECRET")}`) {
    error(401, "unauthorized");
  }
  if (platform === undefined) error(503, "R2 is unavailable");

  // Export the older of the two days that rollup deliberately re-reads. This
  // gives Analytics Engine late arrivals a full extra UTC day before the CC0
  // object becomes immutable.
  const day = addUtcDays(completedUtcDay(new Date()), -1);
  const metaKey = `analytics_cc0_export:${day}`;
  const existing = await db
    .select({ value: meta.value })
    .from(meta)
    .where(eq(meta.key, metaKey))
    .limit(1);
  if (existing.length > 0) return json({ day, objectKey: existing[0].value, exported: false });

  const [counters, docoUniques, versionUniques, projectUniques, siteUniques, pango] =
    await Promise.all([
      db.execute(sql`
      SELECT subject_type, subject_id, day::text AS day, metric, bucket, n::text AS n
      FROM analytics_counters WHERE day = ${day}::date
      ORDER BY subject_type, subject_id, metric, bucket
    `),
      // CARDINALITY ONLY, never the raw sketch. A raw HLL sketch is the register array derived
      // from visitor hashes, and published research (Desfontaines et al., "Cardinality
      // Estimators do not Preserve Privacy") shows it permits membership inference: a holder of
      // the annual HMAC secret could test "did this IP read doco X on day D". Exporting only the
      // count keeps the dump useful for openness with none of that surface, and makes the
      // manifest's "no visitor data" claim literally true.
      db.execute(sql`
      SELECT doco_id, day::text AS day, sketch_version,
             round(hll_cardinality(sketch))::int AS cardinality
      FROM doco_uniques_daily WHERE day = ${day}::date
      ORDER BY doco_id, sketch_version
    `),
      db.execute(sql`
      SELECT doco_id, version_id, day::text AS day, sketch_version,
             round(hll_cardinality(sketch))::int AS cardinality
      FROM doco_version_uniques_daily WHERE day = ${day}::date
      ORDER BY doco_id, version_id, sketch_version
    `),
      db.execute(sql`
      SELECT project_id, day::text AS day, sketch_version,
             round(hll_cardinality(sketch))::int AS cardinality
      FROM project_uniques_daily WHERE day = ${day}::date
      ORDER BY project_id, sketch_version
    `),
      db.execute(sql`
      SELECT day::text AS day, sketch_version,
             round(hll_cardinality(sketch))::int AS cardinality
      FROM site_uniques_daily WHERE day = ${day}::date
      ORDER BY sketch_version
    `),
      db.execute(sql`
      SELECT version_id, day::text AS day, score, stamp_count
      FROM pango_history WHERE day = ${day}::date
      ORDER BY version_id
    `),
    ]);

  const counterRows = counters.rows as unknown as Cc0CounterRow[];
  const publicCounters = filterCc0Counters(counterRows);
  const publicDocoUniques = filterCc0DocoUniques(
    docoUniques.rows as unknown as Cc0DocoUniqueRow[],
    counterRows,
  );
  const publicVersionUniques = filterCc0VersionUniques(
    versionUniques.rows as unknown as Cc0VersionUniqueRow[],
    counterRows,
  );
  const publicProjectUniques = filterCc0ProjectUniques(
    projectUniques.rows as unknown as Cc0ProjectUniqueRow[],
    counterRows,
  );
  const publicSiteUniques = filterCc0SiteUniques(
    siteUniques.rows as unknown as Cc0SiteUniqueRow[],
    counterRows,
  );

  let ndjson = line("manifest", {
    date: day,
    license: "CC0-1.0",
    format: "docolin-analytics-v1",
    breakdownFloor: BREAKDOWN_K,
    note: "Daily aggregate rows only: event counts and unique-reader cardinalities. No raw sketch, request, session, visitor hash, or personal identifier is stored or exported.",
  });
  for (const row of publicCounters) ndjson += line("analytics_counters", row);
  for (const row of publicDocoUniques) ndjson += line("doco_uniques_daily", row);
  for (const row of publicVersionUniques) ndjson += line("doco_version_uniques_daily", row);
  for (const row of publicProjectUniques) ndjson += line("project_uniques_daily", row);
  for (const row of publicSiteUniques) ndjson += line("site_uniques_daily", row);
  for (const row of pango.rows) ndjson += line("pango_history", row);

  const objectKey = `analytics/cc0/${day}.ndjson.gz`;
  const compressed = new Blob([ndjson]).stream().pipeThrough(new CompressionStream("gzip"));
  const compressedBytes = await new Response(compressed).arrayBuffer();
  await platform.env.MEDIA_BUCKET.put(objectKey, compressedBytes, {
    httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
    customMetadata: { license: "CC0-1.0", date: day },
  });
  await db.insert(meta).values({ key: metaKey, value: objectKey }).onConflictDoNothing();
  return json({ day, objectKey, exported: true });
};
