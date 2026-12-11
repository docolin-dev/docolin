import { error, json } from "@sveltejs/kit";
import type { RequestHandler } from "./$types";
import { isCanonicalUuid, isPostgresUuid, rawUrlSearch } from "$lib/doco-urls";
import { getDiscussionEditHistory, getReplyEditHistory } from "$lib/server/discussions";

// Public edit history for a post (the "edited" dropdown). Public per the
// moderation policy; loaded on demand (a reader opens the history) rather than
// baked into every thread payload. Cacheable at the edge since it changes only
// when the post is edited.
const CACHE = "public, max-age=0, s-maxage=300, stale-while-revalidate=86400";
const CACHE_NON_CANONICAL = "private, no-store";

export const GET: RequestHandler = async ({ params, url, setHeaders }) => {
  if (!isPostgresUuid(params.id)) error(404);
  const versions =
    params.kind === "discussion"
      ? await getDiscussionEditHistory(params.id)
      : params.kind === "reply"
        ? await getReplyEditHistory(params.id)
        : null;
  if (versions === null) error(404);

  const isCanonical =
    isCanonicalUuid(params.id) &&
    url.pathname === `/api/discussions/edits/${params.kind}/${params.id}` &&
    rawUrlSearch(url).length === 0;
  setHeaders({ "cache-control": isCanonical ? CACHE : CACHE_NON_CANONICAL });
  return json({ versions });
};
