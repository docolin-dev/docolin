import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { db } from "$lib/server/db";
import { docos, projects, versions } from "$lib/server/db/schema";
import { fromLtree } from "$lib/server/db/schema/types";
import {
  analyticsCounters,
  docoUniquesDaily,
  docoVersionUniquesDaily,
  projectUniquesDaily,
  siteUniquesDaily,
} from "$lib/server/db/schema/analytics";
import {
  buildCounterRollup,
  counterDeltas,
  refusesEmptyReplacement,
  type DocoRollupContext,
  type WaeCounterRow,
} from "$lib/analytics/counter-rollup";
import { KIND_BUCKET_EVENTS } from "$lib/analytics/events";
import {
  HLL_AGG_PARAMS,
  isValidHllRegister,
  SKETCH_VERSION,
  syntheticHashval,
} from "$lib/analytics/hll";
import { KIND_BUCKET_ALL, KIND_BUCKET_OTHER } from "$lib/analytics/buckets";
import { joinKeyParts } from "$lib/analytics/key-separator";
import { isoDay, monthStart } from "$lib/analytics/partition-util";
import { isUuid } from "$lib/analytics/uuid";
import { withoutSingleDocoCountries } from "./project-scope";
import type { WaeUniqueRow } from "./wae";

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Serializes every writer of one day's counters.
 *
 * A day is rewritten by reading its current rows, replacing them, and applying the difference to
 * the all-time totals. Two runs overlapping on the same day would both read the pre-replacement
 * rows and both apply the full difference, so `stats_total` would silently double with nothing to
 * detect or repair it. The lock is held to the end of the transaction, so the second run reads
 * what the first one wrote and computes a difference of zero.
 */
async function lockRollupDay(tx: DbTransaction, day: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`analytics_rollup:${day}`})::bigint)`,
  );
}

/**
 * Held for the monthly union rebuild, which rewrites a whole month from the surviving days.
 *
 * The day lock does not cover it: two runs sitting on different days of one month take different
 * day locks and rebuild the same month at once, and the second one's DELETE cannot see rows the
 * first inserted after it started, so its INSERT collides with them on the monthly primary key
 * and fails a day that would otherwise have rolled. Always taken after the day lock, so the two
 * are acquired in one order everywhere and cannot deadlock against each other.
 */
async function lockRollupMonth(tx: DbTransaction, month: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`analytics_rollup_month:${month}`})::bigint)`,
  );
}

async function docoContexts(docoIds: string[]): Promise<Map<string, DocoRollupContext>> {
  const validIds = [...new Set(docoIds.filter(isUuid))];
  if (validIds.length === 0) return new Map();
  const [docoRows, versionRows] = await Promise.all([
    // Left, not inner: the join enriches a doco with its kind, it does not decide whether the
    // doco is real. A doco with no published version still exists and is still readable at a
    // pinned version, so it must not be mistaken for a forged id.
    db
      .select({ docoId: docos.id, projectId: docos.projectId, kind: versions.kind })
      .from(docos)
      .leftJoin(versions, eq(versions.id, docos.latestPublishedVersionId))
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
        kindPath: row.kind === null ? "" : fromLtree(row.kind),
        versionIds: versionIdsByDoco.get(row.docoId) ?? new Set<string>(),
      },
    ]),
  );
}

/** Which of these claimed project ids exist. An observation naming any other is not published. */
async function knownProjectIds(claimed: string[]): Promise<Set<string>> {
  const ids = [...new Set(claimed.filter(isUuid))];
  if (ids.length === 0) return new Set();
  const rows = await db.select({ id: projects.id }).from(projects).where(inArray(projects.id, ids));
  return new Set(rows.map((row) => row.id));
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
 * if any version of the doco declares it. The labels are derived when a version is written, so
 * this reads a short array per version rather than the markdown it came from.
 */
async function withCheckedTabLabels(observations: WaeCounterRow[]): Promise<WaeCounterRow[]> {
  const docoIds = new Set(
    observations
      .filter((row) => row.event === "tab_choice" && row.bucket.length > 0)
      .map((row) => row.docoId)
      .filter(isUuid),
  );
  if (docoIds.size === 0) return observations;

  const declared = await db
    .select({ docoId: versions.docoId, tabLabels: versions.tabLabels })
    .from(versions)
    .where(inArray(versions.docoId, [...docoIds]));

  const labelsByDoco = new Map<string, Set<string>>();
  for (const row of declared) {
    const labels = labelsByDoco.get(row.docoId) ?? new Set<string>();
    for (const label of row.tabLabels) labels.add(label);
    labelsByDoco.set(row.docoId, labels);
  }

  return observations.filter(
    (row) =>
      row.event !== "tab_choice" ||
      row.bucket.length === 0 ||
      labelsByDoco.get(row.docoId)?.has(row.bucket) === true,
  );
}

export async function replaceCounterDay(
  day: string,
  rawObservations: WaeCounterRow[],
): Promise<number> {
  const observations = await withCheckedTabLabels(await withCheckedKindBuckets(rawObservations));
  const contexts = await docoContexts(observations.map((row) => row.docoId));
  const knownProjects = await knownProjectIds(observations.map((row) => row.projectId));
  const nextRows = await withoutSingleDocoCountries(
    buildCounterRollup(observations, contexts, knownProjects),
    (row) => row,
  );

  await db.transaction(async (tx) => {
    await lockRollupDay(tx, day);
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

    // Measured on the raw read, not on nextRows: reconciliation legitimately empties a day whose
    // only traffic named a doco that has since been deleted. Aborting rolls the transaction back,
    // so the day keeps the rows it already had rather than being emptied by a bad read.
    if (refusesEmptyReplacement(rawObservations.length, previous.length > 0)) {
      throw new Error(
        `Analytics Engine returned no rows for ${day}, which already has ${String(previous.length)} stored. Refusing to replace it.`,
      );
    }

    // The late-arrival window re-reads the last two completed days every hour, so a day is rolled
    // 48 times before it settles and 46 of those find nothing changed. `counterDeltas` already
    // proves that: it walks the union of both keyed sets and reports any key whose count differs,
    // including one present on a single side, so an empty result means the two sets are identical
    // and the delete-and-reinsert below would write back exactly what is already stored.
    const changes = counterDeltas(previous, nextRows);
    if (changes.length === 0) return;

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

    {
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
        ORDER BY rows.subject_type, rows.subject_id, rows.metric, rows.bucket
        ON CONFLICT (subject_type, subject_id, metric, bucket)
        DO UPDATE SET n = stats_total.n + excluded.n
      `);
      // Only the keys just written can have reached zero, and stats_total has no index on `n`, so
      // asking the whole all-time table would seq-scan it inside both advisory locks. `<= 0`
      // rather than `= 0` because a negative total must never be published.
      //
      // RETURNING, because a negative one is not a tidy-up: it is the delta arithmetic having gone
      // wrong, and this row is the only evidence of it. stats_total is never recomputed from
      // scratch, so deleting quietly leaves the figure permanently short with nothing to find.
      const removed = await tx.execute<{ subject_type: string; metric: string; n: string }>(sql`
        DELETE FROM stats_total AS st
        USING jsonb_to_recordset(${payload}::jsonb) AS rows(
          subject_type text, subject_id text, metric text, bucket text
        )
        WHERE st.subject_type = rows.subject_type
          AND st.subject_id = rows.subject_id
          AND st.metric = rows.metric
          AND st.bucket = rows.bucket
          AND st.n <= 0
        RETURNING st.subject_type, st.metric, st.n
      `);
      const negative = removed.rows.filter((row) => Number(row.n) < 0);
      if (negative.length > 0) {
        console.error(
          `Analytics all-time totals went negative for ${day} on ${String(negative.length)} keys, for example ${negative[0].subject_type}/${negative[0].metric} at ${negative[0].n}. The delta arithmetic is wrong and those totals are now permanently short.`,
        );
      }
    }
  });
  return nextRows.length;
}

export async function replaceUniqueDay(
  day: string,
  rows: WaeUniqueRow[],
  /** Rebuild every doco's month, not only the ones this day touched. See the rebuild below. */
  rebuildWholeMonth = false,
): Promise<number> {
  // Reconciled against the database on every scope, like the counters path. The ids arrive in a
  // navigation body a caller controls, so a uuid check proves shape and nothing else; without
  // this, sketches accumulate under ids that name nothing in two tables that are never aged out.
  const contexts = await docoContexts(
    rows
      .filter((row) => row.scope === "doco" || row.scope === "doco_version")
      .map((row) => row.subjectId),
  );
  const knownProjects = await knownProjectIds(
    rows.filter((row) => row.scope === "project").map((row) => row.subjectId),
  );
  const docoHashes = new Map<string, string[]>();
  const versionHashes = new Map<string, { docoId: string; versionId: string; hashes: string[] }>();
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
    else if (row.scope === "project" && knownProjects.has(row.subjectId)) {
      const hashes = projectHashes.get(row.subjectId) ?? [];
      hashes.push(hash);
      projectHashes.set(row.subjectId, hashes);
    } else if (row.scope === "doco" && contexts.has(row.subjectId)) {
      const hashes = docoHashes.get(row.subjectId) ?? [];
      hashes.push(hash);
      docoHashes.set(row.subjectId, hashes);
    } else if (
      row.scope === "doco_version" &&
      isUuid(row.subjectId) &&
      isUuid(row.versionId) &&
      contexts.get(row.subjectId)?.versionIds.has(row.versionId) === true
    ) {
      const key = joinKeyParts(row.subjectId, row.versionId);
      const group = versionHashes.get(key) ?? {
        docoId: row.subjectId,
        versionId: row.versionId,
        hashes: [],
      };
      group.hashes.push(hash);
      versionHashes.set(key, group);
    }
  }

  const month = `${day.slice(0, 7)}-01`;
  // The month before it is repaired alongside, because the repair can only reach a month while a
  // day of it is still being rolled, and that stops two days after the month ends. Taken first, so
  // months are always locked oldest to newest and two runs on adjacent months cannot deadlock.
  const previousMonth = isoDay(monthStart(new Date(`${month}T00:00:00Z`), -1));
  await db.transaction(async (tx) => {
    await lockRollupDay(tx, day);
    if (rebuildWholeMonth) await lockRollupMonth(tx, previousMonth);
    await lockRollupMonth(tx, month);
    // Same refusal as the counters path, and it matters more here: the rebuild below unions the
    // whole month from what survives, so a day wrongly emptied takes the month's figure with it.
    const stored = await tx.execute<{ any_stored: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM doco_uniques_daily WHERE day = ${day}::date)
          OR EXISTS (SELECT 1 FROM doco_version_uniques_daily WHERE day = ${day}::date)
          OR EXISTS (SELECT 1 FROM project_uniques_daily WHERE day = ${day}::date)
          OR EXISTS (SELECT 1 FROM site_uniques_daily WHERE day = ${day}::date) AS any_stored
    `);
    // A missing row means the question was not answered, not that nothing is stored, so it counts
    // as stored: the default has to point at refusing, because the alternative is deleting a day's
    // sketches and the month union built from them on a read that never came back.
    if (refusesEmptyReplacement(rows.length, stored.rows[0]?.any_stored ?? true)) {
      throw new Error(
        `Analytics Engine returned no unique registers for ${day}, which already has sketches. Refusing to replace it.`,
      );
    }
    // Only this sketch version. A parameter bump stores its sketches beside the old ones rather
    // than colliding, because a cross-parameter union is an error and the two must coexist, so
    // re-rolling an old day has to replace its own version and leave the other on file.
    // RETURNING, because the month rebuild below needs the docos this day USED to hold as well as
    // the ones it will hold: reconciliation can drop a doco from a day, and that doco's month
    // changes too.
    const removedDocos = await tx
      .delete(docoUniquesDaily)
      .where(and(eq(docoUniquesDaily.day, day), eq(docoUniquesDaily.sketchVersion, SKETCH_VERSION)))
      .returning({ docoId: docoUniquesDaily.docoId });
    await tx
      .delete(docoVersionUniquesDaily)
      .where(
        and(
          eq(docoVersionUniquesDaily.day, day),
          eq(docoVersionUniquesDaily.sketchVersion, SKETCH_VERSION),
        ),
      );
    await tx
      .delete(projectUniquesDaily)
      .where(
        and(
          eq(projectUniquesDaily.day, day),
          eq(projectUniquesDaily.sketchVersion, SKETCH_VERSION),
        ),
      );
    await tx
      .delete(siteUniquesDaily)
      .where(
        and(eq(siteUniquesDaily.day, day), eq(siteUniquesDaily.sketchVersion, SKETCH_VERSION)),
      );

    // One statement per table, not one per subject: a round trip per doco, per version pair and
    // per project would be hundreds of sequential waits inside a transaction that holds both
    // advisory locks.
    const docoRows = [...docoHashes].flatMap(([docoId, hashes]) =>
      hashes.map((hashval) => ({ doco_id: docoId, hashval })),
    );
    if (docoRows.length > 0) {
      await tx.execute(sql`
        INSERT INTO doco_uniques_daily (doco_id, day, sketch_version, sketch)
        SELECT rows.doco_id, ${day}::date, ${SKETCH_VERSION},
               hll_add_agg(rows.hashval::bigint::hll_hashval, ${sql.raw(HLL_AGG_PARAMS)})
        FROM jsonb_to_recordset(${JSON.stringify(docoRows)}::jsonb)
          AS rows(doco_id text, hashval text)
        GROUP BY rows.doco_id
      `);
    }

    const versionRows = [...versionHashes.values()].flatMap((group) =>
      group.hashes.map((hashval) => ({
        doco_id: group.docoId,
        version_id: group.versionId,
        hashval,
      })),
    );
    if (versionRows.length > 0) {
      await tx.execute(sql`
        INSERT INTO doco_version_uniques_daily
          (doco_id, version_id, day, sketch_version, sketch)
        SELECT rows.doco_id, rows.version_id, ${day}::date, ${SKETCH_VERSION},
               hll_add_agg(rows.hashval::bigint::hll_hashval, ${sql.raw(HLL_AGG_PARAMS)})
        FROM jsonb_to_recordset(${JSON.stringify(versionRows)}::jsonb)
          AS rows(doco_id text, version_id text, hashval text)
        GROUP BY rows.doco_id, rows.version_id
      `);
    }

    const projectRows = [...projectHashes].flatMap(([projectId, hashes]) =>
      hashes.map((hashval) => ({ project_id: projectId, hashval })),
    );
    if (projectRows.length > 0) {
      await tx.execute(sql`
        INSERT INTO project_uniques_daily (project_id, day, sketch_version, sketch)
        SELECT rows.project_id, ${day}::date, ${SKETCH_VERSION},
               hll_add_agg(rows.hashval::bigint::hll_hashval, ${sql.raw(HLL_AGG_PARAMS)})
        FROM jsonb_to_recordset(${JSON.stringify(projectRows)}::jsonb)
          AS rows(project_id text, hashval text)
        GROUP BY rows.project_id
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

    // A month is rebuilt from its days rather than amended, because removing one day's
    // contribution from a sketch is not an operation HyperLogLog has. Normally only the docos
    // whose days changed need it: every other month row is already correct, and rebuilding all of
    // them costs a delete, an insert and a union per doco per RUN, growing with the day of the
    // month, on a job that runs hourly to reflect at most two days.
    //
    // `rebuildWholeMonth` is the repair path, and it covers this month and the one before it. A
    // month row is the only source of a doco's per-year unique count, which gates its whole
    // breakdown section, and scoping alone would leave a wrong one unfixable: only the last two
    // completed days are ever re-read. The caller asks for this once a day.
    const touchedDocos = [...new Set([...docoHashes.keys(), ...removedDocos.map((r) => r.docoId)])];
    if (rebuildWholeMonth) {
      await rebuildDocoMonthUnions(tx, previousMonth, null);
      await rebuildSiteMonthUnion(tx, previousMonth);
    }
    if (rebuildWholeMonth || touchedDocos.length > 0) {
      await rebuildDocoMonthUnions(tx, month, rebuildWholeMonth ? null : touchedDocos);
    }
    // Outside the branch above, because this day's registers belong to the site union whether or
    // not any doco's month row had to move.
    await rebuildSiteMonthUnion(tx, month);
  });
  return (
    docoHashes.size + versionHashes.size + projectHashes.size + (siteHashes.length > 0 ? 1 : 0)
  );
}

/**
 * One month's days, as a half-open range so a day belongs to exactly one month.
 *
 * The doco and the site rebuild each ask twice, to check whether the month has days and to select
 * the days it unions. Two of those spelling the boundary differently would rebuild a month from
 * days the check did not count.
 */
function inMonth(month: string): SQL {
  return sql`day >= ${month}::date AND day < (${month}::date + interval '1 month')`;
}

/**
 * Rebuilds a month's doco unions from the days that survive under it.
 *
 * `docoScope` names the docos to rebuild, or null for every doco in the month.
 *
 * A month with no days left is never rebuilt, for the same reason a day is never replaced with
 * nothing: retention drops daily partitions long before the monthly rows age out, so a month whose
 * days are gone would union to zero and delete the only figure that survives them. That row is a
 * doco's per-year unique count, which gates its whole breakdown section.
 */
async function rebuildDocoMonthUnions(
  tx: DbTransaction,
  month: string,
  docoScope: readonly string[] | null,
): Promise<void> {
  // `::text`, because doco_id is a text column here, not uuid. A uuid cast plans as
  // "operator does not exist: text = uuid" and would throw on every run.
  const onlyScoped =
    docoScope === null
      ? sql``
      : sql`AND doco_id IN (VALUES ${sql.join(
          docoScope.map((docoId) => sql`(${docoId}::text)`),
          sql`, `,
        )})`;
  // Asked of the whole month, deliberately unscoped, because the question is whether the month's
  // days still EXIST and not whether these particular docos have any. Retention takes a month's
  // days from everyone at once, so no days for anyone is the shape it leaves. A doco that has no
  // days while other docos in the month do has simply stopped having any, and its month row is
  // then stale: scoping this made that row's fate depend on which other docos happened to share
  // the batch, so the same doco kept or lost readers from a day that no longer exists depending
  // on who it was rolled alongside.
  const daily = await tx.execute<{ any_daily: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM doco_uniques_daily
      WHERE ${inMonth(month)} AND sketch_version = ${SKETCH_VERSION}
    ) AS any_daily
  `);
  // A missing row means the question went unanswered, so it counts as "days exist": the default
  // has to point at leaving the month alone, exactly as the day replacement above does.
  if (!(daily.rows[0]?.any_daily ?? true)) return;
  await tx.execute(sql`
    DELETE FROM doco_uniques_monthly
    WHERE month = ${month}::date AND sketch_version = ${SKETCH_VERSION} ${onlyScoped}
  `);
  await tx.execute(sql`
    INSERT INTO doco_uniques_monthly (doco_id, month, sketch_version, sketch)
    SELECT doco_id, ${month}::date, sketch_version, hll_union_agg(sketch)
    FROM doco_uniques_daily
    WHERE ${inMonth(month)} AND sketch_version = ${SKETCH_VERSION}
      ${onlyScoped}
    GROUP BY doco_id, sketch_version
  `);
}

/**
 * The site's half of the same rebuild, with no refusal: `site_uniques_daily` is not partitioned, so
 * a monthly row cannot outlive the days that built it and there is nothing to protect.
 */
async function rebuildSiteMonthUnion(tx: DbTransaction, month: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM site_uniques_monthly
    WHERE month = ${month}::date AND sketch_version = ${SKETCH_VERSION}
  `);
  await tx.execute(sql`
    INSERT INTO site_uniques_monthly (month, sketch_version, sketch)
    SELECT ${month}::date, sketch_version, hll_union_agg(sketch)
    FROM site_uniques_daily
    WHERE ${inMonth(month)} AND sketch_version = ${SKETCH_VERSION}
    GROUP BY sketch_version
  `);
}
