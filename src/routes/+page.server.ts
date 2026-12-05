import type { PageServerLoad } from "./$types";

// Marketing home. No per-user content, no per-request data. Cache aggressively
// at the edge so cold traffic doesn't bounce through a function invocation.
// `purgeOnRendererChange()` flushes the zone cache on each deploy's build
// version change (on the next cron tick).
//
// Browser caches HTML modestly (5 min) so authors editing this surface see
// their own change soon after a deploy without a hard refresh; `__data.json`
// always revalidates in the browser (max-age=0) with a 1-day edge TTL.
export const load: PageServerLoad = ({ setHeaders, isDataRequest }) => {
  setHeaders({
    "cache-control": isDataRequest
      ? "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800"
      : "public, max-age=300, s-maxage=2592000, stale-while-revalidate=604800",
  });
  return {};
};
