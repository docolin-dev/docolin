import { and, eq, inArray, like, lte, sql } from "drizzle-orm";
import { db } from "$lib/server/db";
import { docos, versions } from "$lib/server/db/schema";
import { fromLtree } from "$lib/server/db/schema/types";
import {
  analyticsCounters,
  docoUniquesDaily,
  docoVersionUniquesDaily,
  projectUniquesDaily,
  siteUniquesDaily,
  statsTotal,
} from "$lib/server/db/schema/analytics";
import {
  buildCounterRollup,
  counterKey,
  type CounterRollupRow,
  type DocoRollupContext,
  type WaeCounterRow,
} from "$lib/analytics/counter-rollup";
import { KIND_BUCKET_EVENTS } from "$lib/analytics/events";
import { COUNTRY_BREAKDOWN_METRIC } from "$lib/analytics/subject-stats";
import {
  HLL_AGG_PARAMS,
  isValidHllRegister,
  SKETCH_VERSION,
  syntheticHashval,
} from "$lib/analytics/hll";
import { KIND_BUCKET_ALL, KIND_BUCKET_OTHER } from "$lib/analytics/buckets";
import { joinKeyParts } from "$lib/analytics/key-separator";
import { TAB_MARKER, tabLabelsInSource } from "./tab-labels";
import { isUuid } from "$lib/analytics/uuid";
import { projectsPublishingSeveralDocos } from "./project-scope";
import type { WaeUniqueRow } from "./wae";

async function docoContexts(docoIds: string[]): Promise<Map<string, DocoRollupContext>> {
  const validIds = [...new Set(docoIds.filter(isUuid))];
  if (validIds.length === 0) return new Map();
  const [docoRows, versionRows] = await Promise.all([
    db
      .select({ docoId: docos.id, projectId: docos.projectId, kind: versions.kind })
      .from(docos)
      .innerJoin(versions, eq(versions.id, docos.latestPublishedVersionId))
      .where(inArray(docos.id, validIds)),
    db
      .select({ docoId: versions.docoId, versionId: versions.id })
      .from(versions)
      .where(inArray(versions.docoId, validIds)),
  ]);
  const versionIdsByDoco = new Map<string, Set<string>>();
  for (const row of versionRows) {
    const ids = versionIdsByDoco.get(row.docoId) ?? new Set<string>();
    ids.add(row.versionId);
    versionIdsByDoco.set(row.docoId, ids);
  }
  return new Map(
    docoRows.map((row) => [
      row.docoId,
      {
        projectId: row.projectId,
        kindPath: fromLtree(row.kind),
        versionIds: versionIdsByDoco.get(row.docoId) ?? new Set<string>(),
      },
    ]),
  );
}

/**
 * Every kind path that may appear publicly: the kinds docos are actually published under, plus
 * their ancestors, since a reader can filter or browse by a parent topic that holds no doco of
 * its own.
 */
async function knownKindPaths(): Promise<Set<string>> {
  const rows = await db.selectDistinct({ kind: versions.kind }).from(versions);
  const known = new Set<string>();
  for (const row of rows) {
    const segments = fromLtree(row.kind).split("/");
    for (let depth = 1; depth <= segments.length; depth += 1) {
      known.add(segments.slice(0, depth).join("/"));
    }
  }
  return known;
}

/**
 * Replaces any kind bucket that names no real topic with OTHER, so a value someone invented
 * cannot reach the public breakdowns or the open data. The edge already rejects anything not
 * shaped like a kind path; this is what makes the survivors true.
 */
async function withCheckedKindBuckets(observations: WaeCounterRow[]): Promise<WaeCounterRow[]> {
  const namesAKind = (row: WaeCounterRow): boolean =>
    (KIND_BUCKET_EVENTS as readonly string[]).includes(row.event) &&
    row.bucket.length > 0 &&
    row.bucket !== KIND_BUCKET_ALL;
  if (!observations.some(namesAKind)) return observations;

  const known = await knownKindPaths();
  return observations.map((row) =>
    namesAKind(row) && !known.has(row.bucket) ? { ...row, bucket: KIND_BUCKET_OTHER } : row,
  );
}

/**
 * Drops any `tab_choice` naming a tab its doco does not have.
 *
 * The event carries no version, and a reader may have been on an older one, so a label counts
 * if any version of the doco declares it. Only bodies containing the tab marker are fetched;
 * parsing dominates the cost here.
 */
async function withCheckedTabLabels(observations: WaeCounterRow[]): Promise<WaeCounterRow[]> {
  const docoIds = new Set(
    observations
      .filter((row) => row.event === "tab_choice" && row.bucket.length > 0)
      .map((row) => row.docoId)
      .filter(isUuid),
  );
  if (docoIds.size === 0) return observations;

  const bodies = await db
    .select({ docoId: versions.docoId, bodyText: versions.bodyText })
    .from(versions)
    .where(and(inArray(versions.docoId, [...docoIds]), like(versions.bodyText, `%${TAB_MARKER}%`)));

  const labelsByDoco = new Map<string, Set<string>>();
  for (const row of bodies) {
    const labels = labelsByDoco.get(row.docoId) ?? new Set<string>();
    for (const label of tabLabelsInSource(row.bodyText)) labels.add(label);
    labelsByDoco.set(row.docoId, labels);
  }

  return observations.filter(
    (row) =>
      row.event !== "tab_choice" ||
      row.bucket.length === 0 ||
      labelsByDoco.get(row.docoId)?.has(row.bucket) === true,
  );
}

/**
 * Drops the country breakdown of a project that has published only one doco.
 *
 * A country is never broken out for a single doco at any audience size. With one doco published,
 * a project's country totals are exactly that doco's, so publishing them would be the same
 * disclosure by another name. The site-wide country rows are untouched, which is why this filters
 * the rolled-up rows by subject rather than the observations.
 */
async function withoutSingleDocoCountries(rows: CounterRollupRow[]): Promise<CounterRollupRow[]> {
  const namesAProjectCountry = (row: CounterRollupRow): boolean =>
    row.subjectType === "project" && row.metric === COUNTRY_BREAKDOWN_METRIC;
  // Gated on whether any candidate row exists, not on whether any id survived `isUuid`: a batch
  // whose ids are all forged would otherwise skip the filter and let those rows through.
  if (!rows.some(namesAProjectCountry)) return rows;

  const projectIds = new Set(rows.filter(namesAProjectCountry).map((row) => row.subjectId));
  const publishesSeveral = await projectsPublishingSeveralDocos([...projectIds]);

  return rows.filter(
    (row) =>
      row.subjectType !== "project" ||
      row.metric !== COUNTRY_BREAKDOWN_METRIC ||
      publishesSeveral.has(row.subjectId),
  );
}

export async function replaceCounterDay(
  day: string,
  rawObservations: WaeCounterRow[],
): Promise<number> {
  const observations = await withCheckedTabLabels(await withCheckedKindBuckets(rawObservations));
  const contexts = await docoContexts(observations.map((row) => row.docoId));
  const nextRows = await withoutSingleDocoCountries(buildCounterRollup(observations, contexts));

  await db.transaction(async (tx) => {
    const previous = await tx
      .select({
        subjectType: analyticsCounters.subjectType,
        subjectId: analyticsCounters.subjectId,
        metric: analyticsCounters.metric,
        bucket: analyticsCounters.bucket,
        n: analyticsCounters.n,
      })
      .from(analyticsCounters)
      .where(eq(analyticsCounters.day, day));

    await tx.delete(analyticsCounters).where(eq(analyticsCounters.day, day));
    if (nextRows.length > 0) {
      const payload = JSON.stringify(
        nextRows.map((row) => ({
          subject_type: row.subjectType,
          subject_id: row.subjectId,
          metric: row.metric,
          bucket: row.bucket,
          n: row.n,
        })),
      );
      await tx.execute(sql`
        INSERT INTO analytics_counters (subject_type, subject_id, day, metric, bucket, n)
        SELECT rows.subject_type, rows.subject_id, ${day}::date,
               rows.metric, rows.bucket, rows.n
        FROM jsonb_to_recordset(${payload}::jsonb) AS rows(
          subject_type text, subject_id text, metric text, bucket text, n bigint
        )
      `);
    }

    const oldByKey = new Map(previous.map((row) => [counterKey(row), row]));
    const nextByKey = new Map(nextRows.map((row) => [counterKey(row), row]));
    const changes: CounterRollupRow[] = [];
    for (const [rowKey, row] of new Map([...oldByKey, ...nextByKey])) {
      const delta = (nextByKey.get(rowKey)?.n ?? 0) - (oldByKey.get(rowKey)?.n ?? 0);
      if (delta !== 0) changes.push({ ...row, n: delta });
    }
    if (changes.length > 0) {
      const payload = JSON.stringify(
        changes.map((row) => ({
          subject_type: row.subjectType,
          subject_id: row.subjectId,
          metric: row.metric,
          bucket: row.bucket,
          n: row.n,
        })),
      );
      await tx.execute(sql`
        INSERT INTO stats_total (subject_type, subject_id, metric, bucket, n)
        SELECT rows.subject_type, rows.subject_id, rows.metric, rows.bucket, rows.n
        FROM jsonb_to_recordset(${payload}::jsonb) AS rows(
          subject_type text, subject_id text, metric text, bucket text, n bigint
        )
        ON CONFLICT (subject_type, subject_id, metric, bucket)
        DO UPDATE SET n = stats_total.n + excluded.n
      `);
    }
    await tx.delete(statsTotal).where(lte(statsTotal.n, 0));
  });
  return nextRows.length;
}

export async function replaceUniqueDay(day: string, rows: WaeUniqueRow[]): Promise<number> {
  const contexts = await docoContexts(
    rows.filter((row) => row.scope === "doco_version").map((row) => row.docoId),
  );
  const docoHashes = new Map<string, string[]>();
  const versionHashes = new Map<string, { docoId: string; versionId: string; hashes: string[] }>();
  // A project observation carries its project id in the same blob the doco scope uses for the
  // doco id (WaeUniqueRow.docoId), so read it from there.
  const projectHashes = new Map<string, string[]>();
  const siteHashes: string[] = [];
  for (const row of rows) {
    // Skip an out-of-range register/rank so one malformed WAE row can't make syntheticHashval
    // throw and abort the whole day's rollup transaction. The edge validates these on write.
    if (!isValidHllRegister(row.register, row.rank)) {
      continue;
    }
    const hash = syntheticHashval({ index: row.register, rank: row.rank }).toString();
    if (row.scope === "site") siteHashes.push(hash);
    else if (row.scope === "project" && isUuid(row.docoId)) {
      const hashes = projectHashes.get(row.docoId) ?? [];
      hashes.push(hash);
      projectHashes.set(row.docoId, hashes);
    } else if (row.scope === "doco" && isUuid(row.docoId)) {
      const hashes = docoHashes.get(row.docoId) ?? [];
      hashes.push(hash);
      docoHashes.set(row.docoId, hashes);
    } else if (
      row.scope === "doco_version" &&
      isUuid(row.docoId) &&
      isUuid(row.versionId) &&
      contexts.get(row.docoId)?.versionIds.has(row.versionId) === true
    ) {
      const key = joinKeyParts(row.docoId, row.versionId);
      const group = versionHashes.get(key) ?? {
        docoId: row.docoId,
        versionId: row.versionId,
        hashes: [],
      };
      group.hashes.push(hash);
      versionHashes.set(key, group);
    }
  }

  const month = `${day.slice(0, 7)}-01`;
  await db.transaction(async (tx) => {
    await tx.delete(docoUniquesDaily).where(eq(docoUniquesDaily.day, day));
    await tx.delete(docoVersionUniquesDaily).where(eq(docoVersionUniquesDaily.day, day));
    await tx.delete(projectUniquesDaily).where(eq(projectUniquesDaily.day, day));
    await tx.delete(siteUniquesDaily).where(eq(siteUniquesDaily.day, day));

    for (const [docoId, hashes] of docoHashes) {
      const values = sql.join(
        hashes.map((hash) => sql`(${hash}::hll_hashval)`),
        sql`, `,
      );
      await tx.execute(sql`
        INSERT INTO doco_uniques_daily (doco_id, day, sketch_version, sketch)
        SELECT ${docoId}, ${day}::date, ${SKETCH_VERSION},
               hll_add_agg(registers.hashval, ${sql.raw(HLL_AGG_PARAMS)})
        FROM (VALUES ${values}) AS registers(hashval)
      `);
    }
    for (const group of versionHashes.values()) {
      const values = sql.join(
        group.hashes.map((hash) => sql`(${hash}::hll_hashval)`),
        sql`, `,
      );
      await tx.execute(sql`
        INSERT INTO doco_version_uniques_daily
          (doco_id, version_id, day, sketch_version, sketch)
        SELECT ${group.docoId}, ${group.versionId}, ${day}::date, ${SKETCH_VERSION},
               hll_add_agg(registers.hashval, ${sql.raw(HLL_AGG_PARAMS)})
        FROM (VALUES ${values}) AS registers(hashval)
      `);
    }
    for (const [projectId, hashes] of projectHashes) {
      const values = sql.join(
        hashes.map((hash) => sql`(${hash}::hll_hashval)`),
        sql`, `,
      );
      await tx.execute(sql`
        INSERT INTO project_uniques_daily (project_id, day, sketch_version, sketch)
        SELECT ${projectId}, ${day}::date, ${SKETCH_VERSION},
               hll_add_agg(registers.hashval, ${sql.raw(HLL_AGG_PARAMS)})
        FROM (VALUES ${values}) AS registers(hashval)
      `);
    }
    if (siteHashes.length > 0) {
      const values = sql.join(
        siteHashes.map((hash) => sql`(${hash}::hll_hashval)`),
        sql`, `,
      );
      await tx.execute(sql`
        INSERT INTO site_uniques_daily (day, sketch_version, sketch)
        SELECT ${day}::date, ${SKETCH_VERSION}, hll_add_agg(registers.hashval, ${sql.raw(HLL_AGG_PARAMS)})
        FROM (VALUES ${values}) AS registers(hashval)
      `);
    }

    await tx.execute(sql`DELETE FROM doco_uniques_monthly WHERE month = ${month}::date`);
    await tx.execute(sql`
      INSERT INTO doco_uniques_monthly (doco_id, month, sketch_version, sketch)
      SELECT doco_id, ${month}::date, sketch_version, hll_union_agg(sketch)
      FROM doco_uniques_daily
      WHERE day >= ${month}::date AND day < (${month}::date + interval '1 month')
      GROUP BY doco_id, sketch_version
    `);
    await tx.execute(sql`DELETE FROM site_uniques_monthly WHERE month = ${month}::date`);
    await tx.execute(sql`
      INSERT INTO site_uniques_monthly (month, sketch_version, sketch)
      SELECT ${month}::date, sketch_version, hll_union_agg(sketch)
      FROM site_uniques_daily
      WHERE day >= ${month}::date AND day < (${month}::date + interval '1 month')
      GROUP BY sketch_version
    `);
  });
  return (
    docoHashes.size + versionHashes.size + projectHashes.size + (siteHashes.length > 0 ? 1 : 0)
  );
}
