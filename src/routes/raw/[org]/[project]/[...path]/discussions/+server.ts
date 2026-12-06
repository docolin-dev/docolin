import { error } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { isCanonicalDiscussionListSearch, rawUrlSearch } from "$lib/doco-urls";
import { getDiscussionListMarkdownWithMeta } from "$lib/server/doco-content";
import type { ThreadFilter } from "$lib/server/discussions";

// Raw markdown index of a doco's discussions. `?status=open|closed|all` filters;
// default is the full list. Reader-independent; short edge TTL since the list
// changes as threads are opened / replied to.

const CACHE = "public, max-age=0, s-maxage=120, stale-while-revalidate=600";
const CACHE_NON_CANONICAL = "private, no-store";

export const GET: RequestHandler = async ({ params, url, setHeaders }) => {
  const statusParam = url.searchParams.get("status");
  const filter: ThreadFilter =
    statusParam === "open" || statusParam === "closed" ? statusParam : "all";

  const res = await getDiscussionListMarkdownWithMeta(
    params.org,
    params.project,
    params.path,
    filter,
  );
  if (res === null) error(404);

  const isCanonical =
    url.pathname === res.canonicalPathname && isCanonicalDiscussionListSearch(rawUrlSearch(url));
  setHeaders({
    "content-type": "text/markdown; charset=utf-8",
    "cache-control": isCanonical ? CACHE : CACHE_NON_CANONICAL,
  });
  return new Response(res.markdown);
};
