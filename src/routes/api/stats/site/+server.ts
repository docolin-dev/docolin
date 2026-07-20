import { json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { PUBLIC_STATS_CACHE_CONTROL } from "$lib/analytics/subject-stats";
import { readSiteUniqueYears, readSubjectStats } from "$lib/server/analytics/public-stats";

export const GET: RequestHandler = async ({ setHeaders }) => {
  const [stats, uniqueReaders] = await Promise.all([
    readSubjectStats("site", ""),
    readSiteUniqueYears(),
  ]);
  setHeaders({ "cache-control": PUBLIC_STATS_CACHE_CONTROL });
  return json({ stats, uniqueReaders });
};
