import { error, json, type RequestEvent, type ServerLoadEvent } from "@sveltejs/kit";
import {
  isCanonicalLocalizedPathname,
  isCanonicalUuid,
  rawUrlSearch,
  dataPathname,
  encodeDocoUrlPath,
  pathFromSourcePath,
} from "../../doco-urls";
import { CANONICAL_DATA_SEARCH, resolveProjectBySlug, resolveProjectDoco } from "../doco-resolve";
import { readSubjectStats } from "./public";
import type { PublicSubjectStats } from "../../stats/types";
type Scope = PublicSubjectStats["scope"];
const privateCache = "private, no-store",
  cache = "public, max-age=0, s-maxage=900";
export function statsApi(scope: Scope): (event: RequestEvent) => Promise<Response> {
  return async (event: RequestEvent) => {
    const raw = event.url,
      id = event.params.projectId ?? event.params.docoId ?? "";
    const fail = (status: number): Response =>
      json(
        { error: status === 404 ? "not_found" : "unavailable" },
        { status, headers: { "cache-control": privateCache } },
      );
    if (rawUrlSearch(raw)) return fail(400);
    if (
      (scope !== "site" && !isCanonicalUuid(id)) ||
      !isCanonicalLocalizedPathname(raw.pathname, "/api/stats/" + scope + (id ? "/" + id : ""))
    )
      return fail(404);
    try {
      const stats = await readSubjectStats(scope, id);
      if (!stats) return fail(404);
      return json(stats, { headers: { "cache-control": cache } });
    } catch {
      return fail(503);
    }
  };
}
async function resolveStatsOwner(
  org: string,
  project: string,
  path: string,
): Promise<string | null> {
  const resolved = await resolveProjectDoco(org, project, path);
  if (
    !resolved?.doco.pathInSource ||
    !resolved.doco.latestPublishedVersionId ||
    pathFromSourcePath(resolved.doco.pathInSource, resolved.proj.subpath) !== path
  )
    return null;
  return resolved.doco.docoId;
}

// A pinned document can outlive the current owner of its unversioned path.
// Keep this lookup independent of both the immutable HTML and the stats cache.
export async function statsOwner(event: RequestEvent): Promise<Response> {
  const { org, project, path } = event.params;
  const headers = { "cache-control": privateCache };
  if (!org || !project || !path || rawUrlSearch(event.url))
    return new Response(null, { status: 400, headers });
  try {
    const docoId = await resolveStatsOwner(org, project, path);
    return docoId ? json({ docoId }, { headers }) : new Response(null, { status: 404, headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

export async function statsPage(event: ServerLoadEvent): Promise<{
  stats: PublicSubjectStats;
  root: string;
  path: string;
  api: string;
}> {
  const { org, project, path } = event.params,
    raw = new URL(event.request.url);
  const scope = path ? "doco" : project ? "project" : "site";
  const root = project && org ? "/" + org + "/" + project : "";
  const expected = "/stats" + root + (path ? "/" + encodeDocoUrlPath(path) : "");
  const fail = (code: 400 | 404 | 503): never => {
    event.setHeaders({ "cache-control": privateCache });
    error(code);
  };
  // Paraglide rewrites request.url and SvelteKit strips the data suffix from event.url.
  // Validate the original locale as well as the exact wire query (including a bare "?").
  if (rawUrlSearch(raw) !== (event.isDataRequest ? CANONICAL_DATA_SEARCH : "")) return fail(400);
  if (!isCanonicalLocalizedPathname(event.url.pathname, expected)) return fail(404);
  if (
    !isCanonicalLocalizedPathname(
      raw.pathname,
      event.isDataRequest ? dataPathname(expected) : expected,
    )
  )
    return fail(404);
  let id = "";
  if (project && org) {
    if (path) {
      id = (await resolveStatsOwner(org, project, path).catch(() => fail(503))) ?? fail(404);
    } else {
      const proj = await resolveProjectBySlug(org, project).catch(() => fail(503));
      if (!proj) return fail(404);
      id = proj.projectId;
    }
  }
  const stats = await readSubjectStats(scope, id).catch(() => fail(503));
  if (!stats) return fail(404);
  event.setHeaders({ "cache-control": cache });
  return {
    stats,
    root,
    path: path ?? "",
    api: "/api/stats/" + scope + (id ? "/" + id : ""),
  };
}
