import type { RequestHandler } from "./$types";
import { rawUrlSearch } from "$lib/doco-urls";
import { docoCardSpecWithMeta } from "$lib/og/resolve";
import { ogImageResponse } from "$lib/og/endpoint";

// OG card for a doco, addressed by the same URL parts as the viewer
// (/{org}/{project}/{path}). Re-derives the card fields server-side so the
// image is always in sync with the doco; only the exact canonical pathname with
// no query string gets the 30-day edge cache so sync purges reach every key.
const CACHE_NON_CANONICAL = "private, no-store";

export const GET: RequestHandler = async (event) => {
  const { org, project, path } = event.params;
  const res = await docoCardSpecWithMeta(org, project, path);
  if (res === null) return ogImageResponse(event, null);
  const isCanonical =
    event.url.pathname === res.canonicalPathname && rawUrlSearch(event.url).length === 0;
  return ogImageResponse(event, res.spec, isCanonical ? undefined : CACHE_NON_CANONICAL);
};
