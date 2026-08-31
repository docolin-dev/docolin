import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";
import { PUBLIC_STATS_CACHE_CONTROL } from "$lib/analytics/subject-stats";
import { resolveProjectBySlug } from "$lib/server/doco-resolve";

export const load: PageServerLoad = async ({ params, setHeaders, isDataRequest }) => {
  const project = await resolveProjectBySlug(params.org, params.project);
  if (project === null) error(404);

  setHeaders({
    "cache-control": isDataRequest ? "private, no-store" : PUBLIC_STATS_CACHE_CONTROL,
  });
  return {
    projectId: project.projectId,
    projectName: project.projectDisplayName ?? project.projectSlug,
    organizationName: project.orgDisplayName ?? project.orgSlug,
  };
};
