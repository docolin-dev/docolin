import { json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { PUBLIC_STATS_CACHE_CONTROL } from "$lib/analytics/subject-stats";
import { readSubjectStats } from "$lib/server/analytics/public-stats";

export const GET: RequestHandler = async ({ setHeaders }) => {
  const stats = await readSubjectStats("site", "");
  setHeaders({ "cache-control": PUBLIC_STATS_CACHE_CONTROL });
  return json({ stats });
};
