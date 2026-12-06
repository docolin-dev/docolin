import { error } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { isCanonicalDiscussionThreadRequest, rawUrlSearch } from "$lib/doco-urls";
import { getDiscussionMarkdownWithMeta } from "$lib/server/doco-content";

// Raw markdown for a discussion thread (original post + flat replies) under a
// doco, so agents can read community Q&A / fixes the same way they read a guide.
// Reader-independent; cached briefly since threads change as replies come in.
// Non-canonical aliases (slugless or stale-slug refs) and query-string variants
// stay `private, no-store` so canonical-ref purges cover every edge entry.

const CACHE = "public, max-age=0, s-maxage=120, stale-while-revalidate=600";
const CACHE_NON_CANONICAL = "private, no-store";

export const GET: RequestHandler = async ({ params, url, setHeaders }) => {
  const res = await getDiscussionMarkdownWithMeta(
    params.org,
    params.project,
    params.path,
    params.ref,
  );
  if (res === null) error(404);

  const cacheControl =
    url.pathname === res.canonicalPathname &&
    isCanonicalDiscussionThreadRequest(params.ref, res.canonicalRef, rawUrlSearch(url))
      ? CACHE
      : CACHE_NON_CANONICAL;
  setHeaders({ "content-type": "text/markdown; charset=utf-8", "cache-control": cacheControl });
  return new Response(res.markdown);
};
