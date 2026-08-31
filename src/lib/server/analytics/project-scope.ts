import { and, count, inArray, isNotNull, min } from "drizzle-orm";
import {
  countryScopeOf,
  withoutSingleDocoCountryRows,
  type CountrySubject,
} from "$lib/analytics/country-scope";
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
  return (await publishedDocoScope(projectIds)).publishesSeveral;
}

/**
 * How many published docos each of these projects has, in the two shapes the rules ask for.
 *
 * Both come from one query because a caller needing one usually needs the other, and they are not
 * derivable from each other: a project with no published doco is in neither. The country rule asks
 * "more than one"; the offsets ask "exactly one, and which", because a one-doco project's figures
 * ARE that doco's and both must draw the same offset. See `offsetSubjectOf`.
 */
export async function publishedDocoScope(projectIds: string[]): Promise<{
  publishesSeveral: Set<string>;
  soleDoco: Map<string, string>;
}> {
  // `project_id` is a uuid column: one malformed id errors the whole query.
  const ids = projectIds.filter(isUuid);
  const publishesSeveral = new Set<string>();
  const soleDoco = new Map<string, string>();
  if (ids.length === 0) return { publishesSeveral, soleDoco };
  const counts = await db
    .select({ projectId: docos.projectId, total: count(), anyDocoId: min(docos.id) })
    .from(docos)
    .where(and(inArray(docos.projectId, ids), isNotNull(docos.latestPublishedVersionId)))
    .groupBy(docos.projectId);
  for (const row of counts) {
    if (row.total > 1) publishesSeveral.add(row.projectId);
    // A min() over the group, so it names the one doco exactly when the group holds one.
    else if (row.total === 1 && row.anyDocoId !== null) soleDoco.set(row.projectId, row.anyDocoId);
  }
  return { publishesSeveral, soleDoco };
}

/**
 * Whether the site as a whole publishes at most one doco, in which case its country breakdown
 * would be that doco's under another name.
 *
 * The same rule projects get, applied to the site subject, which otherwise had nothing checking
 * it. It holds today only because the corpus is larger than one, which is a fact about the
 * corpus and not a guarantee. Two rows are enough to answer it.
 */
export async function siteHidesCountry(): Promise<boolean> {
  const rows = await db
    .select({ id: docos.id })
    .from(docos)
    .where(isNotNull(docos.latestPublishedVersionId))
    .limit(2);
  return rows.length <= 1;
}

/** Looks up the two facts `withoutSingleDocoCountryRows` needs, then applies it. */
export async function withoutSingleDocoCountries<T>(
  rows: T[],
  subjectOf: (row: T) => CountrySubject,
): Promise<T[]> {
  // Gated on candidate rows, not on valid ids: an all-forged batch must still reach the filter.
  const candidates = rows.filter((row) => countryScopeOf(subjectOf(row)) !== null);
  if (candidates.length === 0) return rows;

  const [publishesSeveral, hidesSite] = await Promise.all([
    projectsPublishingSeveralDocos(
      candidates
        .filter((row) => countryScopeOf(subjectOf(row)) === "project")
        .map((row) => subjectOf(row).subjectId),
    ),
    candidates.some((row) => countryScopeOf(subjectOf(row)) === "site")
      ? siteHidesCountry()
      : Promise.resolve(false),
  ]);
  return withoutSingleDocoCountryRows(rows, subjectOf, publishesSeveral, hidesSite);
}
