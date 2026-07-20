import { desc, eq } from "drizzle-orm";
import { db } from "$lib/server/db";
import { isoDay } from "$lib/analytics/partition-util";
import { versions } from "$lib/server/db/schema";
import { pangoHistory } from "$lib/server/db/schema/analytics";

/**
 * Persists today's sparse Pango snapshot when the displayed score or effective
 * stamp count changed since the last snapshot. The recompute cron calls this
 * after updating a version, keeping history off the stamp write path.
 */
export async function snapshotPangoHistory(versionId: string, now = new Date()): Promise<boolean> {
  const current = (
    await db
      .select({
        score: versions.verificationScore,
        stampCount: versions.verificationStampCount,
      })
      .from(versions)
      .where(eq(versions.id, versionId))
      .limit(1)
  ).at(0);
  if (current === undefined) return false;

  const previous = (
    await db
      .select({ score: pangoHistory.score, stampCount: pangoHistory.stampCount })
      .from(pangoHistory)
      .where(eq(pangoHistory.versionId, versionId))
      .orderBy(desc(pangoHistory.day))
      .limit(1)
  ).at(0);
  if (previous?.score === current.score && previous.stampCount === current.stampCount) return false;

  const day = isoDay(now);
  await db
    .insert(pangoHistory)
    .values({ versionId, day, score: current.score, stampCount: current.stampCount })
    .onConflictDoUpdate({
      target: [pangoHistory.versionId, pangoHistory.day],
      set: { score: current.score, stampCount: current.stampCount },
    });
  return true;
}
