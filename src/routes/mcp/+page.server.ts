import type { PageServerLoad } from "./$types";

// Public MCP landing. No per-user content; the only dynamic value is the
// endpoint URL, derived from the request origin and identical for every reader
// on a given host, so it stays edge-cacheable like the marketing home.
// `purgeOnRendererChange()` flushes the zone cache on each deploy's build
// version change (on the next cron tick).
export const load: PageServerLoad = ({ url, setHeaders, isDataRequest }) => {
  setHeaders({
    "cache-control": isDataRequest
      ? "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800"
      : "public, max-age=300, s-maxage=2592000, stale-while-revalidate=604800",
  });
  return { endpoint: `${url.origin}/api/mcp` };
};
