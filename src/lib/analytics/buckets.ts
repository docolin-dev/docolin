// Engagement is bucketed at the edge and only the bucket is ever stored. A raw scroll
// percentage or a precise dwell time, joined to anything else, is a fingerprint; a bucket
// out of a handful is not. See EVENT_DIMENSIONS in ./events.ts.
//
// No env and no crypto, so the edge worker and the beacon client share these exactly.
//
// Fixed ladders are recomputed server-side, so a crafted payload cannot invent one. Kind, tab
// label, locale and host arrive as free text: each is narrowed to a shape here, and the two that
// can be checked against something real (kind, tab label) are checked again at rollup.

// Relative, not `$lib`: the edge worker bundles this file and resolves no SvelteKit aliases.
import { canonicalLocaleTag } from "../locale-tag";

export const SCROLL_BUCKETS = ["0-25", "25-50", "50-75", "75-100"] as const;
export type ScrollBucket = (typeof SCROLL_BUCKETS)[number];

/**
 * Buckets a reading-progress fraction (0..1). Boundaries belong to the higher bucket, so a
 * reader who reached exactly a quarter of the page is counted as having passed it.
 * Non-finite or out-of-range input clamps rather than throwing: this runs on a public,
 * unauthenticated write path.
 */
export function scrollBucket(progress: number): ScrollBucket {
  // NaN compares false against every bound, so it must be caught before the ladder;
  // infinities must fall through it and clamp, not be lumped in with NaN.
  if (Number.isNaN(progress)) return "0-25";
  if (progress < 0.25) return "0-25";
  if (progress < 0.5) return "25-50";
  if (progress < 0.75) return "50-75";
  return "75-100";
}

export const READ_TIME_BUCKETS = [
  "<20s",
  "20-60s",
  "1-3m",
  "3-10m",
  "10-30m",
  "30-60m",
  ">1h",
] as const;
export type ReadTimeBucket = (typeof READ_TIME_BUCKETS)[number];

/**
 * Buckets active-visible dwell time in milliseconds. The first boundary is 20s to match what
 * `trackDwell` treats as "a real read, not a bounce", so both figures use one definition.
 *
 * The ladder runs past an hour because readers work along with a guide rather than just reading
 * it, so one top bucket would hide the difference between a reference and a tutorial.
 */
export function readTimeBucket(activeMs: number): ReadTimeBucket {
  if (Number.isNaN(activeMs)) return "<20s";
  if (activeMs < 20_000) return "<20s";
  if (activeMs < 60_000) return "20-60s";
  if (activeMs < 180_000) return "1-3m";
  if (activeMs < 600_000) return "3-10m";
  if (activeMs < 1_800_000) return "10-30m";
  if (activeMs < 3_600_000) return "30-60m";
  return ">1h";
}

/** The rank buckets in display order. `rankBucket` also returns "unknown", which is not shown. */
export const RANK_BUCKETS = ["1", "2", "3", "4", "5", "6-10", "11-20", "21+"] as const;

// Shared by the beacon that sends an open-ended bucket and the rollup that checks one, so a
// whitelist compares two values that were bounded the same way.
export const MAX_BUCKET_CHARS = 80;

/**
 * Cuts a bucket to `MAX_BUCKET_CHARS` code points and returns a trimmed, well-formed string.
 *
 * Postgres refuses a lone surrogate as `jsonb`, and the rollup writes a whole day through one
 * `jsonb_to_recordset`, so one such bucket fails that day's insert on every retry until the
 * source data ages out of Analytics Engine. A beacon can send one through a `\uD83D` JSON escape,
 * and cutting code units rather than code points would manufacture one here. Grapheme clusters
 * may still split, which is a cosmetic cut rather than a broken string.
 */
export function boundBucketValue(value: string): string {
  return Array.from(value.trim()).slice(0, MAX_BUCKET_CHARS).join("").trimEnd().toWellFormed();
}

/**
 * Every surface a search can run on. `mcp` is written server-side by the MCP search handler;
 * CLIENT_SEARCH_SURFACES are the website's own.
 */
export const SEARCH_SURFACES = ["palette", "hero", "search", "mcp"] as const;
export const CLIENT_SEARCH_SURFACES = ["palette", "hero", "search"] as const;

export type SearchSurface = (typeof SEARCH_SURFACES)[number];
export type ClientSearchSurface = (typeof CLIENT_SEARCH_SURFACES)[number];

const MAX_KIND_SEGMENTS = 6;
const MAX_KIND_LENGTH = 64;

/**
 * Buckets for a search that was unfiltered, and for a kind that named no real topic. Uppercase so
 * they cannot collide with a real kind path, which is always lowercased below.
 */
export const KIND_BUCKET_ALL = "ALL";
export const KIND_BUCKET_OTHER = "OTHER";

/**
 * The locale to store, or "" when the claimed one is not a language tag.
 *
 * A doco's content language is an open set, so this is gated on shape rather than on a list
 * docolin controls: a doco written in any language still has to be counted. The navigation beacon
 * carries the locale in its request body, where any caller picks it, so this cannot trust sync.
 */
export function localeBucket(locale: string | undefined | null): string {
  return canonicalLocaleTag(locale);
}

/**
 * Reduces a claimed kind path to something that can safely become public data.
 *
 * A kind reaches analytics from places we do not control: a `?kind=` in the URL, an argument an
 * AI client passes to the search tool. Nothing downstream rejects an unknown kind, it simply
 * matches no docos, so without this an arbitrary sentence would be stored as a bucket and, at
 * the k floor, published in the open data. That would break the promise that a search's words
 * are never kept. Anything not shaped like a kind path becomes the OTHER sentinel; the rollup
 * later checks the survivors against the real taxonomy.
 */
export function kindBucket(kind: string | undefined | null): string {
  const trimmed = kind?.trim().toLowerCase() ?? "";
  if (trimmed.length === 0) return KIND_BUCKET_ALL;
  if (trimmed.length > MAX_KIND_LENGTH) return KIND_BUCKET_OTHER;
  const segments = trimmed.split("/");
  if (segments.length > MAX_KIND_SEGMENTS) return KIND_BUCKET_OTHER;
  for (const segment of segments) {
    if (segment.length === 0) return KIND_BUCKET_OTHER;
    for (const character of segment) {
      const isDigit = character >= "0" && character <= "9";
      const isLetter = character >= "a" && character <= "z";
      if (!isDigit && !isLetter && character !== "-") return KIND_BUCKET_OTHER;
    }
  }
  return trimmed;
}

/**
 * How many results of a settled search count as shown. A result further down was probably never
 * looked at, so counting it would report an audience the doco did not really have. Five is where
 * `rankBucket` stops resolving single positions.
 */
export const SEARCH_IMPRESSION_LIMIT = 5;

/** What one settled search records, whether a person ran it or an AI client did. */
export type SearchEvent =
  | { event: "search_run"; surface: SearchSurface; bucket: string }
  | { event: "search_zero"; surface: SearchSurface; bucket: string }
  | { event: "search_impression"; surface: SearchSurface; docoId: string };

/**
 * The events one settled search produces: a run, then either a zero or an impression for each of
 * the top results. Website and MCP searches go through this together so their figures stay
 * comparable; a change here reaches both at once.
 */
export function searchEvents(
  surface: SearchSurface,
  kind: string | undefined | null,
  docoIds: readonly string[],
): SearchEvent[] {
  const bucket = kindBucket(kind);
  if (docoIds.length === 0) {
    return [
      { event: "search_run", surface, bucket },
      { event: "search_zero", surface, bucket },
    ];
  }
  return [
    { event: "search_run", surface, bucket },
    ...docoIds
      .slice(0, SEARCH_IMPRESSION_LIMIT)
      .map((docoId): SearchEvent => ({ event: "search_impression", surface, docoId })),
  ];
}

/**
 * Buckets a zero-based search result rank. Exact positions past the first page tell us
 * nothing and only sharpen the row, so the tail collapses.
 */
export function rankBucket(rank: number): string {
  if (!Number.isInteger(rank) || rank < 0) return "unknown";
  if (rank < 5) return String(rank + 1);
  if (rank < 10) return "6-10";
  if (rank < 20) return "11-20";
  return "21+";
}

/** No DNS name is longer than this, but the URL parser accepts a host of any length. */
const MAX_HOST_LENGTH = 253;

/**
 * Normalises a URL to the bare host we are willing to store. Never a path, never a query:
 * a referrer path leaks what the reader was doing elsewhere, and an outbound URL leaks
 * where exactly they went. Returns "" when the input is not a usable absolute URL.
 *
 * An over-long host is dropped rather than cut, because a cut host is a different host: two
 * unrelated referrers would otherwise share a bucket and be published as one site.
 */
export function hostOf(rawUrl: string): string {
  if (rawUrl.length === 0 || !URL.canParse(rawUrl)) return "";
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  const host = parsed.hostname.toLowerCase();
  return host.length <= MAX_HOST_LENGTH ? host : "";
}
