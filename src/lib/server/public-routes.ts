// Allowlist of SvelteKit route IDs whose GET/HEAD handlers are strictly
// reader-independent (never read `event.locals.auth`, `dbUser`, or
// `personalOrg`). Skipping WorkOS session validation and the per-request
// `findUserByWorkosId` query on these routes avoids an extra serial Neon round
// trip for signed-in readers on uncached hits (including sidebar `__data.json`
// navigations) and guarantees `authHandle` never attaches a `Set-Cookie` header
// to a publicly edge-cached response.
//
// Default-safe: any unlisted route, any unmatched path (`routeId === null`),
// and every non-GET/HEAD request (such as POST form actions on docos or
// discussions) still runs full auth. Per-user UI on these pages hydrates
// client-side via `/api/session` (not in this list, always `private, no-store`).
export const SESSIONLESS_PUBLIC_GET_ROUTES: ReadonlySet<string> = new Set([
  "/",
  "/about",
  "/browse",
  "/compare",
  "/for-projects",
  "/mcp",
  "/privacy",
  "/sponsor",
  "/terms",
  "/sitemap.xml",
  "/stats",
  "/stats/[org=org]/[project]/[...path]",
  "/api/stats/site",
  "/api/stats/owner/[org=org]/[project]/[...path]",
  "/api/stats/project/[projectId]",
  "/api/stats/doco/[docoId]",
  "/api/search",
  "/api/doco-preview",
  "/api/versions/[versionId]/pango-score",
  "/api/discussions/edits/[kind]/[id]",
  "/[org=org]",
  "/[org=org]/[project]/[...path]",
  "/[org=org]/[project]/[...path]/discussions",
  "/[org=org]/[project]/[...path]/discussions/[ref]",
  "/[org=org]/[project]/[...path]/discussions/new",
  "/[root=kind]/[...rest]",
  "/raw/[org]/[project]/[...path]",
  "/raw/[org]/[project]/[...path]/discussions",
  "/raw/[org]/[project]/[...path]/discussions/[ref]",
  "/og/doco/[org]/[project]/[...path]",
  "/og/kind/[...path]",
  "/og/profile/[slug]",
]);

export function isSessionlessPublicGet(method: string, routeId: string | null): boolean {
  if (routeId === null) return false;
  if (method !== "GET" && method !== "HEAD") return false;
  return SESSIONLESS_PUBLIC_GET_ROUTES.has(routeId);
}
