import { error } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { encodeDocoUrlPath, isProjectIndexPath, rawUrlSearch } from "$lib/doco-urls";
import { getDocoContent, buildDocoMarkdown } from "$lib/server/doco-content";

// Raw markdown for a doco. `/raw/{org}/{project}/{path}` (and `/raw/{org}/{project}`
// for project-root `index`) serves the latest version's body + an attribution
// footer as text/markdown; `@{sha-or-number}` pins a version. Reader-independent
// and edge-cacheable: only a full 40-char commit SHA matching a single doco row
// is immutable; latest requests require a canonical pathname and empty query
// string so sync/discussion purges cover every cached key. Backs the MCP fetch
// tool and direct curl/agent access.

const CACHE_LATEST = "public, max-age=0, s-maxage=300, stale-while-revalidate=86400";
const CACHE_VERSIONED = "public, max-age=31536000, immutable";
const CACHE_NON_CANONICAL = "private, no-store";

export const GET: RequestHandler = async ({ params, url, setHeaders }) => {
  const content = await getDocoContent(params.org, params.project, params.path);
  if (content === null) error(404);

  let cacheControl: string;
  if (content.isImmutableVersion) {
    cacheControl = CACHE_VERSIONED;
  } else if (content.isLatestRequest) {
    const canonicalPathnames = [
      `/raw/${content.orgSlug}/${content.projectSlug}/${encodeDocoUrlPath(content.pathFromProjectRoot)}`,
    ];
    if (isProjectIndexPath(content.pathFromProjectRoot)) {
      canonicalPathnames.push(`/raw/${content.orgSlug}/${content.projectSlug}`);
    }
    cacheControl =
      canonicalPathnames.includes(url.pathname) && rawUrlSearch(url).length === 0
        ? CACHE_LATEST
        : CACHE_NON_CANONICAL;
  } else {
    cacheControl = CACHE_LATEST;
  }

  setHeaders({
    "content-type": "text/markdown; charset=utf-8",
    "cache-control": cacheControl,
  });
  return new Response(buildDocoMarkdown(content, url.origin));
};
