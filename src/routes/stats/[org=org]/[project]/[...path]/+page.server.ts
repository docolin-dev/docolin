import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";
import { PUBLIC_STATS_CACHE_CONTROL } from "$lib/analytics/subject-stats";
import { rebuildPathInSource } from "$lib/doco-urls";
import { resolveDocoIdentity, resolveProjectBySlug, getDocoHeader } from "$lib/server/doco-resolve";

export const load: PageServerLoad = async ({ params, setHeaders, isDataRequest }) => {
  const project = await resolveProjectBySlug(params.org, params.project);
  if (project === null) error(404);
  const identity = await resolveDocoIdentity(
    project.gitSourceId,
    rebuildPathInSource(params.path, project.subpath),
  );
  if (identity === null) error(404);
  const header = await getDocoHeader(identity.latestPublishedVersionId);
  if (header.title === null) error(404);

  setHeaders({
    "cache-control": isDataRequest ? "private, no-store" : PUBLIC_STATS_CACHE_CONTROL,
  });
  return {
    docoId: identity.docoId,
    title: header.title,
    kindSegments: header.kindSegments,
    docoHref: `/${params.org}/${params.project}/${params.path}`,
    projectStatsHref: `/stats/${params.org}/${params.project}`,
  };
};
