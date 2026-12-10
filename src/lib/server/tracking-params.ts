import type { Handle } from "@sveltejs/kit";

// Query parameters added by ad networks, social platforms, and newsletters
// that carry no meaning for docolin. Because latest public routes reject any
// non-empty query string from the Cloudflare edge cache to keep cache purges
// exact, viral links carrying these params would otherwise bypass the CDN and
// hit the Worker and Neon on every click.
//
// Stripping them with a publicly cacheable 301 before Paraglide, DB, or auth
// handles run absorbs repeated tracking URLs at the edge and redirects unique
// per-click IDs (like fbclid) onto the edge-cached canonical URL with zero DB
// or SSR work.

const TRACKING_PARAM_PREFIXES = ["utm_"] as const;

const TRACKING_PARAMS: ReadonlySet<string> = new Set([
  "fbclid",
  "gclid",
  "gbraid",
  "wbraid",
  "dclid",
  "srsltid",
  "msclkid",
  "twclid",
  "ttclid",
  "li_fat_id",
  "igshid",
  "igsh",
  "mc_cid",
  "mc_eid",
  "yclid",
  "_hsenc",
  "_hsmi",
  "ref",
  "ref_src",
  "ref_url",
  "s",
  "si",
]);

const SKIPPED_PATH_PREFIXES = [
  "/api",
  "/_app",
  "/og",
  "/raw",
  "/sitemap.xml",
  "/verify",
  "/callback",
  "/signin",
  "/signout",
  "/onboarding",
  "/dashboard/admin",
] as const;

const SVELTEKIT_INTERNAL_SUFFIXES = ["/__data.json", ".html__data.json", "/__route.js"] as const;

export const TRACKING_REDIRECT_CACHE_CONTROL = "public, max-age=86400, s-maxage=86400";

export function isTrackingParam(key: string): boolean {
  const lower = key.toLowerCase();
  if (TRACKING_PARAMS.has(lower)) return true;
  for (const prefix of TRACKING_PARAM_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  return false;
}

function decodePathnameSafely(pathname: string): string | null {
  try {
    let result = "";
    let cursor = 0;
    while (cursor < pathname.length) {
      const idx = pathname.indexOf("%25", cursor);
      if (idx === -1) {
        result += decodeURI(pathname.slice(cursor));
        break;
      }
      if (idx > cursor) {
        result += decodeURI(pathname.slice(cursor, idx));
      }
      result += "%25";
      cursor = idx + 3;
    }
    return result;
  } catch {
    return null;
  }
}

function stripOptionalLocalePrefix(pathname: string, knownLocales: readonly string[]): string {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0) return "/";
  const firstLower = segments[0].toLowerCase();
  for (const locale of knownLocales) {
    if (firstLower === locale.toLowerCase()) {
      return segments.length === 1 ? "/" : `/${segments.slice(1).join("/")}`;
    }
  }
  return `/${segments.join("/")}`;
}

function matchesSegmentPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function hasSvelteKitInternalSuffix(pathname: string): boolean {
  for (const suffix of SVELTEKIT_INTERNAL_SUFFIXES) {
    if (pathname.endsWith(suffix)) return true;
  }
  return false;
}

export function shouldSkipTrackingStrip(
  pathname: string,
  knownLocales: readonly string[] = [],
): boolean {
  if (hasSvelteKitInternalSuffix(pathname)) return true;
  const decoded = decodePathnameSafely(pathname);
  if (decoded === null) return true;
  if (hasSvelteKitInternalSuffix(decoded)) return true;
  const delocalized = stripOptionalLocalePrefix(decoded, knownLocales);
  for (const prefix of SKIPPED_PATH_PREFIXES) {
    if (matchesSegmentPrefix(delocalized, prefix)) return true;
  }
  return false;
}

/** Returns a cleaned URL with known tracking query parameters removed, or null
 *  when the URL has no tracking parameters or targets a skipped route. */
export function stripTrackingParamsFromUrl(
  url: URL,
  knownLocales: readonly string[] = [],
): URL | null {
  if (url.search.length === 0) return null;
  if (shouldSkipTrackingStrip(url.pathname, knownLocales)) return null;

  const keysToDelete: string[] = [];
  for (const key of url.searchParams.keys()) {
    if (isTrackingParam(key)) {
      keysToDelete.push(key);
    }
  }
  if (keysToDelete.length === 0) return null;

  const clean = new URL(url.href);
  for (const key of keysToDelete) {
    clean.searchParams.delete(key);
  }
  return clean;
}

export function createTrackingParamsHandle(knownLocales: readonly string[] = []): Handle {
  return ({ event, resolve }) => {
    const method = event.request.method;
    if (
      (method !== "GET" && method !== "HEAD") ||
      event.isDataRequest ||
      event.isRemoteRequest ||
      event.isSubRequest ||
      event.url.search.length === 0
    ) {
      return resolve(event);
    }

    // SvelteKit resolves event.route.id (after Paraglide reroute and pathname
    // decoding) before handle() runs, so checking it catches any route alias.
    if (event.route.id && shouldSkipTrackingStrip(event.route.id, knownLocales)) {
      return resolve(event);
    }

    // SvelteKit strips suffixes like /__route.js and /__data.json from
    // event.url before invoking handle(), so also inspect the raw request path.
    const rawPathname = new URL(event.request.url).pathname;
    if (shouldSkipTrackingStrip(rawPathname, knownLocales)) {
      return resolve(event);
    }

    const clean = stripTrackingParamsFromUrl(event.url, knownLocales);
    if (clean === null) {
      return resolve(event);
    }

    return new Response(null, {
      status: 301,
      headers: {
        Location: clean.href,
        "Cache-Control": TRACKING_REDIRECT_CACHE_CONTROL,
      },
    });
  };
}
