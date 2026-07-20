import { and, count, inArray, isNotNull } from "drizzle-orm";
import { isUuid } from "$lib/analytics/uuid";
import { db } from "$lib/server/db";
import { docos } from "$lib/server/db/schema";

/**
 * Which of these projects publish more than one doco.
 *
 * The rule a country breakdown depends on: the rollup refuses to write those rows, and the read
 * path refuses to serve any written while the project was still larger.
 */
export async function projectsPublishingSeveralDocos(projectIds: string[]): Promise<Set<string>> {
  // `project_id` is a uuid column: one malformed id errors the whole query.
  const ids = projectIds.filter(isUuid);
  if (ids.length === 0) return new Set();
  const counts = await db
    .select({ projectId: docos.projectId, total: count() })
    .from(docos)
    .where(and(inArray(docos.projectId, ids), isNotNull(docos.latestPublishedVersionId)))
    .groupBy(docos.projectId);
  return new Set(counts.filter((row) => row.total > 1).map((row) => row.projectId));
}
