import { error, json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { isUuid } from "$lib/analytics/uuid";
import { PUBLIC_STATS_CACHE_CONTROL } from "$lib/analytics/subject-stats";
import { readProjectUniqueYears, readSubjectStats } from "$lib/server/analytics/public-stats";

export const GET: RequestHandler = async ({ params, setHeaders }) => {
  if (!isUuid(params.projectId)) error(404);
  const [stats, uniqueReaders] = await Promise.all([
    readSubjectStats("project", params.projectId),
    readProjectUniqueYears(params.projectId),
  ]);
  setHeaders({ "cache-control": PUBLIC_STATS_CACHE_CONTROL });
  return json({ stats, uniqueReaders });
};
