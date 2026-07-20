import { error, json } from "@sveltejs/kit";
import { asc, eq, sql } from "drizzle-orm";
import type { RequestHandler } from "./$types";
import { db } from "$lib/server/db";
import { docos, stamps, versions } from "$lib/server/db/schema";
import { pangoHistory } from "$lib/server/db/schema/analytics";
import { effectiveStampRows } from "$lib/verification/recompute-core";
import { isoDay } from "$lib/analytics/partition-util";
import { isUuid } from "$lib/analytics/uuid";
import { PUBLIC_STATS_CACHE_CONTROL } from "$lib/analytics/subject-stats";
import { readDocoUniqueYears, readSubjectStats } from "$lib/server/analytics/public-stats";

export const GET: RequestHandler = async ({ params, setHeaders }) => {
  if (!isUuid(params.docoId)) error(404);

  const versionRows = await db
    .select({
      id: versions.id,
      versionNumber: versions.versionNumber,
      versionTag: versions.versionTag,
      isLatest: versions.isLatest,
      score: versions.verificationScore,
      stampCount: versions.verificationStampCount,
      publishedAt: versions.publishedAt,
    })
    .from(versions)
    .innerJoin(docos, eq(docos.id, versions.docoId))
    .where(eq(docos.id, params.docoId))
    .orderBy(asc(versions.versionNumber));
  if (versionRows.length === 0) error(404);

  const ledgerRows = await db
    .select({
      id: stamps.id,
      versionId: stamps.versionId,
      outcome: stamps.outcome,
      source: stamps.source,
      voterUserId: stamps.voterUserId,
      createdAt: stamps.createdAt,
      retractsStampId: stamps.retractsStampId,
    })
    .from(stamps)
    .innerJoin(versions, eq(versions.id, stamps.versionId))
    .where(eq(versions.docoId, params.docoId));

  const byVersion = new Map<string, typeof ledgerRows>();
  for (const row of ledgerRows) {
    const rows = byVersion.get(row.versionId) ?? [];
    rows.push(row);
    byVersion.set(row.versionId, rows);
  }
  const effective = versionRows.flatMap((version) =>
    effectiveStampRows(byVersion.get(version.id) ?? []),
  );

  const outcomes = { worked: 0, workedWithCaveats: 0, didNotWork: 0 };
  const sources = { web: 0, agent: 0 };
  for (const stamp of effective) {
    if (stamp.outcome === "worked") outcomes.worked += 1;
    else if (stamp.outcome === "worked_with_caveats") outcomes.workedWithCaveats += 1;
    else outcomes.didNotWork += 1;

    if (stamp.source === "agent_read" || stamp.source === "agent_executed") sources.agent += 1;
    else sources.web += 1;
  }

  const [history, analytics, uniqueReaders] = await Promise.all([
    db
      .select({
        versionId: pangoHistory.versionId,
        versionNumber: versions.versionNumber,
        versionTag: versions.versionTag,
        day: pangoHistory.day,
        score: pangoHistory.score,
        stampCount: pangoHistory.stampCount,
      })
      .from(pangoHistory)
      // pango_history.version_id is text (the analytics layer is uniformly text-keyed because
      // stats subject_id is polymorphic), so cast it to uuid to join the uuid-keyed core.
      // The value is always a real version uuid, written by the snapshot cron from versions.id.
      .innerJoin(versions, sql`${versions.id} = ${pangoHistory.versionId}::uuid`)
      .where(eq(versions.docoId, params.docoId))
      .orderBy(asc(pangoHistory.day), asc(versions.versionNumber)),
    readSubjectStats("doco", params.docoId),
    readDocoUniqueYears(params.docoId),
  ]);

  const latest = versionRows.find((version) => version.isLatest) ?? versionRows.at(-1);
  if (latest === undefined) error(404);
  setHeaders({
    "cache-control": PUBLIC_STATS_CACHE_CONTROL,
  });
  return json({
    latest: {
      versionId: latest.id,
      versionNumber: latest.versionNumber,
      versionTag: latest.versionTag,
      score: latest.score,
      stampCount: latest.stampCount,
    },
    totalStamps: effective.length,
    outcomes,
    sources,
    versions: versionRows.map((version) => ({
      versionId: version.id,
      versionNumber: version.versionNumber,
      versionTag: version.versionTag,
      publishedDay: isoDay(version.publishedAt),
      score: version.score,
    })),
    asOfDay: isoDay(new Date()),
    history,
    analytics,
    uniqueReaders,
  });
};
