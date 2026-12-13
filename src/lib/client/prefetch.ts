import { preloadCode } from "$app/navigation";
import { deLocalizeUrl } from "$paraglide/runtime";
import { NON_ORG_APP_SEGMENTS } from "$lib/doco-urls";
import { TAXONOMY_ROOTS } from "$lib/reserved-handles";
import { match as matchOrg } from "../../params/org";

// Client-side tab-scoped cache and idle prefetcher for public SvelteKit
// `__data.json` responses.
//
// Why this exists: SvelteKit's built-in `preloadData` only holds one navigation
// in memory (`load_cache`) and public `__data.json` sends `max-age=0` so a
// deploy never strands stale payload schemas in browser disk cache. Without a
// multi-entry tab cache, hovering link B drops link A, and prefetching multiple
// links on page load would throw away every response before click.
//
// How it avoids double work: we wrap `window.fetch` (the exact hook SvelteKit's
// `load_data` documents in `client.js`) only for canonical same-origin GET
// `__data.json` requests. Both background prefetches and user hovers/clicks
// share the same `inFlight` map and bounded LRU `cache`, so a click on an
// in-flight prefetch awaits that exact network request instead of firing a
// second one (even when the response turns out non-cacheable or oversized).
// Only responses whose `Cache-Control` explicitly says `public` (and never
// `private`, `no-store`, or `no-cache`) are stored; server-side auth handling
// forces `private, no-store` whenever session cookies are set. Same-origin
// mutating fetches clear the cache and bump a mutation epoch so pre-mutation
// reads can never be joined or stored after a write.

const DATA_SUFFIX = "/__data.json";
const HTML_DATA_SUFFIX = ".html__data.json";
const INVALIDATED_PARAM = "x-sveltekit-invalidated";
const TRAILING_SLASH_PARAM = "x-sveltekit-trailing-slash";

const MAX_CACHE_ENTRIES = 48;
const MAX_NEGATIVE_ENTRIES = 64;
const MAX_TAB_TTL_MS = 5 * 60 * 1000;
const DEFAULT_NEGATIVE_TTL_MS = 60 * 1000;
const MAX_ENTRY_CHARS = 512 * 1024;
const MAX_PREFETCH_PER_PAGE = 12;
const SIDEBAR_PRIORITY_SLOTS = 4;
const MAX_PRELOAD_CODE_ROUTES = 6;
const PREFETCH_CONCURRENCY = 2;
const WARM_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 500;
const FALLBACK_IDLE_DELAY_MS = 250;

// Static client-only routes with no `+page.server.ts`: preloading their JS
// chunk makes clicks instant without issuing a `__data.json` request.
const STATIC_CODE_ONLY_PATHS = new Set(["/for-projects", "/about", "/compare", "/sponsor"]);

const PRIVATE_SHELL_ROOTS = ["/dashboard", "/preview", "/onboarding"] as const;
const SAFE_READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export type PrefetchTarget =
  | { kind: "data"; pathname: string; dataUrl: string; routeFamily: string }
  | { kind: "code"; pathname: string; routeFamily: string };

interface CachedDataResponse {
  body: string;
  status: number;
  statusText: string;
  headers: [string, string][];
  expiresAt: number;
}

interface InFlightOutcome {
  /** Buffered 200 payload (either stored in LRU cache or oversized one-shot handoff). */
  snapshot: CachedDataResponse | null;
  /** Cloneable live Response for waiting foreground callers when non-cacheable. */
  handoff: Response | null;
}

interface InFlightEntry {
  epoch: number;
  waiters: number;
  handoffRemaining: number;
  settled: boolean;
  promise: Promise<InFlightOutcome>;
}

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

export interface PrefetchAnchorLike {
  href: string | null;
  skippable?: boolean;
  ariaCurrent?: string | null;
  inViewport?: boolean;
}

export interface PrefetchScopeSnapshot {
  pager: readonly PrefetchAnchorLike[];
  navbar: readonly PrefetchAnchorLike[];
  sidebar: readonly PrefetchAnchorLike[];
  content: readonly PrefetchAnchorLike[];
}

function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 48 || code > 57) return null;
  }
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

function cancelBody(res: Response): void {
  void res.body?.cancel().catch(() => undefined);
}

/** Reads a response body incrementally up to `maxChars`. Cancels the stream
 *  early as soon as the limit is exceeded unless `shouldFinishEvenIfOversized()`
 *  is true (e.g. a foreground click joined mid-stream and needs the full body).
 *  Calls `onAbortOversized` synchronously before awaiting cancellation so callers
 *  can drop the `inFlight` entry immediately even if cancelling a teed clone waits
 *  on the sibling stream. */
async function readTextWithinLimit(
  res: Response,
  maxChars: number,
  shouldFinishEvenIfOversized: () => boolean,
  onAbortOversized?: () => void,
): Promise<{ body: string; oversized: boolean } | null> {
  if (res.body === null) {
    const body = await res.text();
    const oversized = body.length > maxChars;
    if (oversized && !shouldFinishEvenIfOversized()) {
      onAbortOversized?.();
      return null;
    }
    return { body, oversized };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let oversized = false;

  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      body += decoder.decode(chunk.value, { stream: true });
      if (body.length > maxChars) {
        oversized = true;
        if (!shouldFinishEvenIfOversized()) {
          onAbortOversized?.();
          await reader.cancel().catch(() => undefined);
          return null;
        }
      }
    }
    body += decoder.decode();
    if (body.length > maxChars) {
      oversized = true;
      if (!shouldFinishEvenIfOversized()) {
        onAbortOversized?.();
        return null;
      }
    }
    return { body, oversized };
  } finally {
    reader.releaseLock();
  }
}

/** Parses `Cache-Control` (and optional `Age`) and returns the tab-scoped TTL
 *  in ms (0 = do not cache). Requires an explicit `public` directive, rejects
 *  `private`/`no-store`/`no-cache`, subtracts edge `Age`, and caps retention
 *  at `MAX_TAB_TTL_MS` so tab memory never outlives freshness. */
export function parsePublicCacheTtlMs(
  cacheControl: string | null,
  maxTtlMs: number = MAX_TAB_TTL_MS,
  ageHeader: string | null = null,
): number {
  if (cacheControl === null || cacheControl.length === 0) return 0;
  let hasPublic = false;
  let sMaxAgeSeconds: number | null = null;
  let maxAgeSeconds: number | null = null;

  for (const rawPart of cacheControl.split(",")) {
    const part = rawPart.trim().toLowerCase();
    if (part.length === 0) continue;
    if (part === "private" || part === "no-store" || part === "no-cache") return 0;
    if (part.startsWith("private=")) return 0;
    if (part === "public") {
      hasPublic = true;
      continue;
    }
    if (part.startsWith("s-maxage=")) {
      const parsed = parseNonNegativeInt(part.slice("s-maxage=".length));
      if (parsed !== null) sMaxAgeSeconds = parsed;
      continue;
    }
    if (part.startsWith("max-age=")) {
      const parsed = parseNonNegativeInt(part.slice("max-age=".length));
      if (parsed !== null) maxAgeSeconds = parsed;
    }
  }

  if (!hasPublic) return 0;
  const effectiveSeconds = sMaxAgeSeconds ?? maxAgeSeconds ?? 0;
  if (effectiveSeconds <= 0) return 0;

  const ageSeconds = ageHeader !== null ? (parseNonNegativeInt(ageHeader) ?? 0) : 0;
  const remainingSeconds = effectiveSeconds - ageSeconds;
  if (remainingSeconds <= 0) return 0;

  return Math.min(remainingSeconds * 1000, maxTtlMs);
}

/** Returns true only when `dePath` is inside a private/local app shell
 *  (`/dashboard`, `/preview`, `/onboarding`), matching whole path segments so
 *  public org handles like `/dashboard-tools` are unaffected. */
export function isPrivateShellPath(dePath: string): boolean {
  return PRIVATE_SHELL_ROOTS.some((prefix) => dePath === prefix || dePath.startsWith(`${prefix}/`));
}

/** Builds the exact `__data.json` URL SvelteKit's `load_data` fetches for a
 *  public route (root layout has no `+layout.server.ts`, so invalidation is `01`). */
export function svelteKitDataUrl(pageUrl: URL): string {
  const dataUrl = new URL(pageUrl.href);
  dataUrl.hash = "";
  const pathname = pageUrl.pathname;
  if (pathname.endsWith(".html")) {
    dataUrl.pathname = `${pathname.slice(0, -5)}${HTML_DATA_SUFFIX}`;
  } else {
    const trimmed = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
    dataUrl.pathname = `${trimmed}${DATA_SUFFIX}`;
  }
  if (pathname.endsWith("/")) {
    dataUrl.searchParams.append(TRAILING_SLASH_PARAM, "1");
  }
  dataUrl.searchParams.append(INVALIDATED_PARAM, "01");
  return dataUrl.href;
}

// A remote sync can transfer this path without a mutation in this tab.
// The edge can purge its copy, but a tab snapshot would outlive the purge.
function isDocoStatsData(url: URL): boolean {
  const path = deLocalizeUrl(url).pathname;
  const suffix = path.endsWith(DATA_SUFFIX) ? DATA_SUFFIX : "__data.json";
  return path.startsWith("/stats/") && path.slice(0, -suffix.length).split("/").length >= 5;
}

/** Returns true when a URL is a canonical same-origin SvelteKit `__data.json`
 *  request eligible for the tab-scoped cache. */
export function isCanonicalDataRequestUrl(url: URL, origin: string): boolean {
  if (url.origin !== origin) return false;
  if (!url.pathname.endsWith(DATA_SUFFIX) && !url.pathname.endsWith(HTML_DATA_SUFFIX)) {
    return false;
  }
  if (isDocoStatsData(url)) return false;
  let sawInvalidated = false;
  for (const [key, value] of url.searchParams.entries()) {
    if (key === INVALIDATED_PARAM && value === "01") {
      sawInvalidated = true;
    } else if (key === TRAILING_SLASH_PARAM && value === "1") {
      continue;
    } else {
      return false;
    }
  }
  return sawInvalidated;
}

function stripHash(url: string): string {
  const idx = url.indexOf("#");
  return idx === -1 ? url : url.slice(0, idx);
}

function stripTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

function decodePathSegments(pathname: string): string[] | null {
  const out: string[] = [];
  for (const raw of pathname.split("/")) {
    if (raw.length === 0) continue;
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded.includes("/")) return null;
      out.push(decoded);
    } catch {
      return null;
    }
  }
  return out;
}

/** Classifies a candidate `href` into a public data prefetch, a code-only
 *  preload, or null (skip). Only strictly public, query-less, edge-cached
 *  routes are classified as `data`. */
export function classifyPrefetchHref(
  rawHref: string,
  currentUrl: URL,
  deLocalize: (url: URL) => URL = (url) => deLocalizeUrl(url),
): PrefetchTarget | null {
  const trimmed = rawHref.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return null;

  let target: URL;
  try {
    target = new URL(trimmed, currentUrl.href);
  } catch {
    return null;
  }

  if (target.origin !== currentUrl.origin) return null;
  if (target.protocol !== "http:" && target.protocol !== "https:") return null;
  // Query-parameterized URLs (such as `/search?q=...`) are never eagerly prefetched.
  if (target.search.length > 0) return null;

  let dePath: string;
  try {
    dePath = deLocalize(target).pathname;
  } catch {
    return null;
  }

  // Non-root trailing-slash paths are non-canonical and stay `private, no-store`
  // on the server. Localized home links (`localizeHref("/")` -> `/de/`, `/fr/`)
  // de-localize to `/` and stay eligible.
  if (dePath !== "/" && target.pathname.length > 1 && target.pathname.endsWith("/")) {
    return null;
  }
  // Skip links to the current page (including same-page hash links and `/de` vs `/de/`).
  if (
    stripTrailingSlash(target.pathname) === stripTrailingSlash(currentUrl.pathname) &&
    currentUrl.search.length === 0
  ) {
    return null;
  }

  if (STATIC_CODE_ONLY_PATHS.has(dePath)) {
    return { kind: "code", pathname: target.pathname, routeFamily: `static:${dePath}` };
  }

  if (dePath === "/") {
    return {
      kind: "data",
      pathname: target.pathname,
      dataUrl: svelteKitDataUrl(target),
      routeFamily: "home",
    };
  }
  if (dePath === "/browse") {
    return {
      kind: "data",
      pathname: target.pathname,
      dataUrl: svelteKitDataUrl(target),
      routeFamily: "browse",
    };
  }
  if (dePath === "/mcp") {
    return {
      kind: "data",
      pathname: target.pathname,
      dataUrl: svelteKitDataUrl(target),
      routeFamily: "mcp",
    };
  }

  const segments = decodePathSegments(dePath);
  if (segments === null) return null;
  if (segments.length === 0) {
    return {
      kind: "data",
      pathname: target.pathname,
      dataUrl: svelteKitDataUrl(target),
      routeFamily: "home",
    };
  }

  const first = segments[0];
  // Kind browse routes: `/[root=kind]` and `/[root=kind]/[...rest]`.
  if (TAXONOMY_ROOTS.has(first)) {
    return {
      kind: "data",
      pathname: target.pathname,
      dataUrl: svelteKitDataUrl(target),
      routeFamily: "kind",
    };
  }

  if (NON_ORG_APP_SEGMENTS.has(first) || !matchOrg(first)) {
    return null;
  }

  // Public org/user profile: `/[org=org]`.
  if (segments.length === 1) {
    return {
      kind: "data",
      pathname: target.pathname,
      dataUrl: svelteKitDataUrl(target),
      routeFamily: "profile",
    };
  }

  // Doco viewer: `/[org=org]/[project]` (project-root index) and
  // `/[org=org]/[project]/[...path]` (3+ segments). Skip discussion subroutes
  // (private data) and pinned `@version` refs (lower click probability,
  // shorter TTL).
  if (segments.length === 2) {
    if (segments[1].includes("@")) return null;
    return {
      kind: "data",
      pathname: target.pathname,
      dataUrl: svelteKitDataUrl(target),
      routeFamily: "doco",
    };
  }
  const docoSegments = segments.slice(2);
  if (docoSegments.includes("discussions")) return null;
  if (docoSegments.some((seg) => seg.includes("@"))) return null;

  return {
    kind: "data",
    pathname: target.pathname,
    dataUrl: svelteKitDataUrl(target),
    routeFamily: "doco",
  };
}

/** Orders sidebar items outward from the currently active link (+1, -1, +2, -2, ...)
 *  so the reader's next/previous docs in the project are warmed first. */
export function orderOutwardFromActive<T>(items: readonly T[], activeIndex: number): T[] {
  if (activeIndex < 0 || activeIndex >= items.length) return [...items];
  const ordered: T[] = [];
  for (let offset = 1; ordered.length < items.length - 1; offset += 1) {
    const nextIdx = activeIndex + offset;
    const prevIdx = activeIndex - offset;
    if (nextIdx < items.length) ordered.push(items[nextIdx]);
    if (prevIdx >= 0) ordered.push(items[prevIdx]);
    if (nextIdx >= items.length && prevIdx < 0) break;
  }
  return ordered;
}

/** Selects the primary content container for in-page link discovery. Prefers an
 *  explicit `data-prefetch-scope="content"` root (doco pages), then `<main>`
 *  (so pages containing many `<article>` cards scan the full list), then
 *  falling back to `<article>`. */
export function selectContentRoot<T>(querySelector: (selector: string) => T | null): T | null {
  return (
    querySelector('[data-prefetch-scope="content"]') ??
    querySelector("main") ??
    querySelector("article")
  );
}

/** Deduplicates and orders candidate anchors across scopes:
 *  1. Prev/next pager, 2. Top navbar, 3. Immediate outward sidebar neighbors,
 *  4. Viewport-visible body links (not starved by long sidebars),
 *  5. Remaining sidebar links, 6. Below-the-fold body links. */
export function orderTargetsFromScopes(
  scopes: PrefetchScopeSnapshot,
  currentUrl: URL,
  deLocalize: (url: URL) => URL = (url) => deLocalizeUrl(url),
): PrefetchTarget[] {
  const seen = new Set<string>();
  const targets: PrefetchTarget[] = [];

  function addAnchor(anchor: PrefetchAnchorLike): boolean {
    if (anchor.skippable === true) return false;
    if (anchor.href === null) return false;
    const classified = classifyPrefetchHref(anchor.href, currentUrl, deLocalize);
    if (classified === null) return false;
    const dedupeKey =
      classified.kind === "data" ? classified.dataUrl : `code:${classified.pathname}`;
    if (seen.has(dedupeKey)) return false;
    seen.add(dedupeKey);
    targets.push(classified);
    return true;
  }

  for (const anchor of scopes.pager) addAnchor(anchor);
  for (const anchor of scopes.navbar) addAnchor(anchor);

  const activeIndex = scopes.sidebar.findIndex((anchor) => anchor.ariaCurrent === "page");
  const orderedSidebar = orderOutwardFromActive(scopes.sidebar, activeIndex);
  let addedSidebarPriority = 0;
  let sidebarResumeIndex = 0;
  for (; sidebarResumeIndex < orderedSidebar.length; sidebarResumeIndex += 1) {
    if (addedSidebarPriority >= SIDEBAR_PRIORITY_SLOTS) break;
    if (addAnchor(orderedSidebar[sidebarResumeIndex])) {
      addedSidebarPriority += 1;
    }
  }

  const inView: PrefetchAnchorLike[] = [];
  const belowFold: PrefetchAnchorLike[] = [];
  for (const anchor of scopes.content) {
    if (anchor.inViewport === true) {
      inView.push(anchor);
    } else {
      belowFold.push(anchor);
    }
  }
  for (const anchor of inView) addAnchor(anchor);
  for (let i = sidebarResumeIndex; i < orderedSidebar.length; i += 1) {
    addAnchor(orderedSidebar[i]);
  }
  for (const anchor of belowFold) addAnchor(anchor);

  return targets;
}

/** Respects Data Saver and slow 2G connections: eager prefetching turns off
 *  automatically while SvelteKit's hover preload remains unaffected. */
export function shouldSkipBackgroundPrefetch(connection?: NetworkInformationLike | null): boolean {
  if (connection === null || connection === undefined) return false;
  if (connection.saveData === true) return true;
  return connection.effectiveType === "slow-2g" || connection.effectiveType === "2g";
}

function hasCustomFetchOptions(init: RequestInit | undefined): boolean {
  if (init === undefined) return false;
  if (init.signal !== undefined) return true;
  if (init.credentials !== undefined && init.credentials !== "same-origin") return true;
  if (init.mode !== undefined && init.mode !== "same-origin" && init.mode !== "cors") return true;
  if (init.cache !== undefined && init.cache !== "default") return true;
  if (init.redirect !== undefined && init.redirect !== "follow") return true;
  if (init.integrity !== undefined && init.integrity.length > 0) return true;
  if (init.keepalive === true) return true;
  if (init.referrer !== undefined || init.referrerPolicy !== undefined) return true;
  if (init.headers !== undefined) {
    const headers = new Headers(init.headers);
    for (const _entry of headers.entries()) {
      return true;
    }
  }
  return false;
}

function buildSyntheticResponse(entry: CachedDataResponse): Response {
  return new Response(entry.body, {
    status: entry.status,
    statusText: entry.statusText,
    headers: entry.headers,
  });
}

function snapshotHeaders(headers: Headers): [string, string][] {
  const out: [string, string][] = [];
  headers.forEach((value, key) => {
    out.push([key, value]);
  });
  return out;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface DataPrefetchCache {
  /** Wrapped `fetch` suitable for assigning to `window.fetch`. */
  fetch: FetchLike;
  /** Warms one canonical `__data.json` URL if not already cached, in flight, or negatively cached. */
  warm: (dataUrl: string) => Promise<void>;
  /** True when a non-expired cached entry or active in-flight request exists. */
  has: (dataUrl: string) => boolean;
  /** True when background warming should skip this URL (cached, in flight, or recently non-cacheable). */
  shouldSkipWarm: (dataUrl: string) => boolean;
  /** Clears cached entries, in-flight joins, and negative cache (bumping mutation epoch). */
  clear: () => void;
  /** Current number of cached entries (for tests/diagnostics). */
  readonly size: number;
}

export interface DataPrefetchCacheOptions {
  baseFetch: FetchLike;
  origin: string;
  getBaseUrl?: () => string;
  now?: () => number;
  maxEntries?: number;
  maxTtlMs?: number;
  maxEntryChars?: number;
  negativeTtlMs?: number;
  warmTimeoutMs?: number;
}

/** Creates an in-memory, bounded LRU cache + in-flight deduplicator for
 *  public canonical SvelteKit `__data.json` responses. */
export function createDataPrefetchCache(options: DataPrefetchCacheOptions): DataPrefetchCache {
  const {
    baseFetch,
    origin,
    getBaseUrl = () => origin,
    now = () => Date.now(),
    maxEntries = MAX_CACHE_ENTRIES,
    maxTtlMs = MAX_TAB_TTL_MS,
    maxEntryChars = MAX_ENTRY_CHARS,
    negativeTtlMs = DEFAULT_NEGATIVE_TTL_MS,
    warmTimeoutMs = WARM_TIMEOUT_MS,
  } = options;

  const cache = new Map<string, CachedDataResponse>();
  const negativeCache = new Map<string, { expiresAt: number; oversized: boolean }>();
  const inFlight = new Map<string, InFlightEntry>();
  let epoch = 0;

  function invalidateAll(): void {
    epoch += 1;
    cache.clear();
    negativeCache.clear();
    inFlight.clear();
  }

  function getFresh(key: string): CachedDataResponse | null {
    const entry = cache.get(key);
    if (entry === undefined) return null;
    if (now() >= entry.expiresAt) {
      cache.delete(key);
      return null;
    }
    // Refresh LRU position.
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }

  function getNegative(key: string): { expiresAt: number; oversized: boolean } | null {
    const entry = negativeCache.get(key);
    if (entry === undefined) return null;
    if (now() >= entry.expiresAt) {
      negativeCache.delete(key);
      return null;
    }
    return entry;
  }

  function isNegativelyCached(key: string): boolean {
    return getNegative(key) !== null;
  }

  function isOversizedCached(key: string): boolean {
    return getNegative(key)?.oversized === true;
  }

  function recordNegative(
    key: string,
    customTtlMs: number = negativeTtlMs,
    oversized = false,
  ): void {
    const effectiveTtlMs = Math.min(customTtlMs, maxTtlMs);
    if (effectiveTtlMs <= 0) return;
    if (negativeCache.has(key)) {
      negativeCache.delete(key);
    } else if (negativeCache.size >= MAX_NEGATIVE_ENTRIES) {
      const currentTime = now();
      for (const [k, entry] of negativeCache.entries()) {
        if (currentTime >= entry.expiresAt) negativeCache.delete(k);
      }
      if (negativeCache.size >= MAX_NEGATIVE_ENTRIES) {
        const oldestKey = negativeCache.keys().next().value;
        if (oldestKey !== undefined) negativeCache.delete(oldestKey);
      }
    }
    negativeCache.set(key, { expiresAt: now() + effectiveTtlMs, oversized });
  }

  function store(key: string, entry: CachedDataResponse): void {
    if (entry.body.length > maxEntryChars) return;
    negativeCache.delete(key);
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= maxEntries) {
      const currentTime = now();
      for (const [k, v] of cache.entries()) {
        if (currentTime >= v.expiresAt) cache.delete(k);
      }
      if (cache.size >= maxEntries) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
    }
    cache.set(key, entry);
  }

  async function warm(dataUrl: string): Promise<void> {
    if (isDocoStatsData(new URL(dataUrl, origin))) return;
    const key = stripHash(dataUrl);
    if (getFresh(key) !== null || inFlight.has(key) || isNegativelyCached(key)) return;

    const startEpoch = epoch;
    const entry: InFlightEntry = {
      epoch: startEpoch,
      waiters: 0,
      handoffRemaining: 0,
      settled: false,
      promise: Promise.resolve({ snapshot: null, handoff: null }),
    };

    const controller =
      warmTimeoutMs > 0 && typeof AbortController === "function" ? new AbortController() : null;
    const timeoutId =
      controller !== null
        ? setTimeout(() => {
            if (entry.waiters === 0 || startEpoch !== epoch) {
              controller.abort();
            }
          }, warmTimeoutMs)
        : null;
    const init = {
      credentials: "same-origin",
      priority: "low",
      ...(controller !== null ? { signal: controller.signal } : {}),
    } as RequestInit;

    const promise = baseFetch(key, init)
      .then(async (res): Promise<InFlightOutcome> => {
        if (startEpoch !== epoch) {
          entry.settled = true;
          if (inFlight.get(key) === entry) inFlight.delete(key);
          cancelBody(res);
          return { snapshot: null, handoff: null };
        }
        const ttlMs =
          res.status === 200 && !res.redirected
            ? parsePublicCacheTtlMs(
                res.headers.get("cache-control"),
                maxTtlMs,
                res.headers.get("age"),
              )
            : 0;
        if (ttlMs <= 0) {
          recordNegative(key);
          entry.settled = true;
          if (inFlight.get(key) === entry) inFlight.delete(key);
          if (entry.waiters > 0) {
            entry.handoffRemaining = entry.waiters;
            return { snapshot: null, handoff: res };
          }
          cancelBody(res);
          return { snapshot: null, handoff: null };
        }

        const expiresAt = now() + ttlMs;
        const contentLength = parseNonNegativeInt(res.headers.get("content-length") ?? "");
        if (contentLength !== null && contentLength > maxEntryChars) {
          recordNegative(key, ttlMs, true);
          entry.settled = true;
          if (inFlight.get(key) === entry) inFlight.delete(key);
          if (entry.waiters > 0) {
            entry.handoffRemaining = entry.waiters;
            return { snapshot: null, handoff: res };
          }
          cancelBody(res);
          return { snapshot: null, handoff: null };
        }

        const readResult = await readTextWithinLimit(
          res,
          maxEntryChars,
          () => entry.waiters > 0 && startEpoch === epoch,
          () => {
            entry.settled = true;
            if (inFlight.get(key) === entry) inFlight.delete(key);
            if (startEpoch === epoch) {
              recordNegative(key, expiresAt - now(), true);
            }
          },
        );
        entry.settled = true;
        if (inFlight.get(key) === entry) inFlight.delete(key);
        if (startEpoch !== epoch || readResult === null) {
          return { snapshot: null, handoff: null };
        }

        const snapshot: CachedDataResponse = {
          body: readResult.body,
          status: res.status,
          statusText: res.statusText,
          headers: snapshotHeaders(res.headers),
          expiresAt,
        };
        if (!readResult.oversized) {
          if (now() < expiresAt) {
            store(key, snapshot);
          }
          return { snapshot, handoff: null };
        }
        recordNegative(key, expiresAt - now(), true);
        return entry.waiters > 0 ? { snapshot, handoff: null } : { snapshot: null, handoff: null };
      })
      .catch((): InFlightOutcome => {
        entry.settled = true;
        if (inFlight.get(key) === entry) inFlight.delete(key);
        return { snapshot: null, handoff: null };
      })
      .finally(() => {
        if (timeoutId !== null) clearTimeout(timeoutId);
      });

    entry.promise = promise;
    inFlight.set(key, entry);
    await promise;
  }

  const wrappedFetch: FetchLike = async (input, init) => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();

    const rawUrl = input instanceof Request ? input.url : input;
    let parsed: URL | null;
    try {
      parsed = rawUrl instanceof URL ? rawUrl : new URL(rawUrl, getBaseUrl());
    } catch {
      parsed = null;
    }

    if (method === "POST" && parsed?.origin === origin && parsed.pathname === "/api/e")
      return baseFetch(input, init);
    if (!SAFE_READ_METHODS.has(method)) {
      if (parsed !== null && parsed.origin === origin) {
        invalidateAll();
        const mutationPromise = baseFetch(input, init);
        // Clear again when the mutation settles so any background warm started
        // while the write ran on the server cannot survive post-write.
        void mutationPromise.then(invalidateAll, invalidateAll);
        return mutationPromise;
      }
      return baseFetch(input, init);
    }

    if (
      method !== "GET" ||
      input instanceof Request ||
      hasCustomFetchOptions(init) ||
      parsed === null
    ) {
      return baseFetch(input, init);
    }

    if (!isCanonicalDataRequestUrl(parsed, origin)) {
      return baseFetch(input, init);
    }

    const key = stripHash(parsed.href);

    // Allow one retry through fresh cache/`inFlight` if a joined pre-mutation
    // request was invalidated while we waited, so recovery still deduplicates.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cached = getFresh(key);
      if (cached !== null) {
        return buildSyntheticResponse(cached);
      }

      const pending = inFlight.get(key);
      if (pending !== undefined && !pending.settled) {
        const joinEpoch = pending.epoch;
        pending.waiters += 1;
        const outcome = await pending.promise;
        if (outcome.snapshot !== null && joinEpoch === epoch) {
          return buildSyntheticResponse(outcome.snapshot);
        }
        if (outcome.handoff !== null) {
          pending.handoffRemaining -= 1;
          if (joinEpoch === epoch) {
            return pending.handoffRemaining > 0 ? outcome.handoff.clone() : outcome.handoff;
          }
          if (pending.handoffRemaining <= 0) {
            cancelBody(outcome.handoff);
          }
        }
        if (joinEpoch !== epoch && attempt === 0) {
          continue;
        }
        // In-flight request failed or settled unshareable: run directly.
        return baseFetch(input, init);
      }

      break;
    }

    const startEpoch = epoch;
    const networkPromise = baseFetch(input, init);
    const entry: InFlightEntry = {
      epoch: startEpoch,
      waiters: 0,
      handoffRemaining: 0,
      settled: false,
      promise: Promise.resolve({ snapshot: null, handoff: null }),
    };

    const cachePromise = networkPromise
      .then(async (res): Promise<InFlightOutcome> => {
        if (startEpoch !== epoch) {
          entry.settled = true;
          if (inFlight.get(key) === entry) inFlight.delete(key);
          return { snapshot: null, handoff: null };
        }
        const ttlMs =
          res.status === 200 && !res.redirected
            ? parsePublicCacheTtlMs(
                res.headers.get("cache-control"),
                maxTtlMs,
                res.headers.get("age"),
              )
            : 0;
        if (ttlMs <= 0) {
          recordNegative(key);
          entry.settled = true;
          if (inFlight.get(key) === entry) inFlight.delete(key);
          if (entry.waiters > 0) {
            entry.handoffRemaining = entry.waiters;
            return { snapshot: null, handoff: res.clone() };
          }
          return { snapshot: null, handoff: null };
        }

        const expiresAt = now() + ttlMs;
        const contentLength = parseNonNegativeInt(res.headers.get("content-length") ?? "");
        const knownTooLarge =
          (contentLength !== null && contentLength > maxEntryChars) || isOversizedCached(key);
        if (knownTooLarge) {
          if (contentLength !== null && contentLength > maxEntryChars) {
            recordNegative(key, ttlMs, true);
          }
          entry.settled = true;
          if (inFlight.get(key) === entry) inFlight.delete(key);
          if (entry.waiters > 0) {
            entry.handoffRemaining = entry.waiters;
            return { snapshot: null, handoff: res.clone() };
          }
          return { snapshot: null, handoff: null };
        }

        // Clone synchronously in this first `.then` microtask before the
        // foreground caller's `await networkPromise` begins reading `res.body`.
        const cloned = res.clone();
        const readResult = await readTextWithinLimit(
          cloned,
          maxEntryChars,
          () => entry.waiters > 0 && startEpoch === epoch,
          () => {
            entry.settled = true;
            if (inFlight.get(key) === entry) inFlight.delete(key);
            if (startEpoch === epoch) {
              recordNegative(key, expiresAt - now(), true);
            }
          },
        );
        entry.settled = true;
        if (inFlight.get(key) === entry) inFlight.delete(key);
        if (startEpoch !== epoch || readResult === null) {
          return { snapshot: null, handoff: null };
        }

        const snapshot: CachedDataResponse = {
          body: readResult.body,
          status: res.status,
          statusText: res.statusText,
          headers: snapshotHeaders(res.headers),
          expiresAt,
        };
        if (!readResult.oversized) {
          if (now() < expiresAt) {
            store(key, snapshot);
          }
          return { snapshot, handoff: null };
        }
        recordNegative(key, expiresAt - now(), true);
        return entry.waiters > 0 ? { snapshot, handoff: null } : { snapshot: null, handoff: null };
      })
      .catch((): InFlightOutcome => {
        entry.settled = true;
        if (inFlight.get(key) === entry) inFlight.delete(key);
        return { snapshot: null, handoff: null };
      });

    entry.promise = cachePromise;
    inFlight.set(key, entry);
    return networkPromise;
  };

  return {
    fetch: wrappedFetch,
    warm,
    has: (dataUrl: string): boolean => {
      const key = stripHash(dataUrl);
      return getFresh(key) !== null || inFlight.has(key);
    },
    shouldSkipWarm: (dataUrl: string): boolean => {
      const key = stripHash(dataUrl);
      return getFresh(key) !== null || inFlight.has(key) || isNegativelyCached(key);
    },
    clear: invalidateAll,
    get size(): number {
      return cache.size;
    },
  };
}

function isSkippableAnchor(anchor: HTMLAnchorElement): boolean {
  const target = anchor.getAttribute("target");
  if (target !== null && target.length > 0 && target !== "_self") return true;
  if (anchor.hasAttribute("download")) return true;
  const rel = anchor.getAttribute("rel");
  if (rel?.toLowerCase().split(" ").includes("external")) return true;
  if (anchor.closest("[data-sveltekit-reload]") !== null) return true;
  if (anchor.closest('[data-sveltekit-preload-data="off"]') !== null) return true;
  if (anchor.closest('[aria-hidden="true"]') !== null) return true;
  return false;
}

function isElementVisible(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
}

function isElementInViewport(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  return rect.bottom >= 0 && rect.top <= window.innerHeight;
}

function snapshotAnchor(anchor: HTMLAnchorElement, checkViewport = false): PrefetchAnchorLike {
  return {
    href: anchor.getAttribute("href"),
    skippable: isSkippableAnchor(anchor),
    ariaCurrent: anchor.getAttribute("aria-current"),
    inViewport: checkViewport ? isElementInViewport(anchor) : false,
  };
}

function collectOrderedTargets(currentUrl: URL): PrefetchTarget[] {
  const pagerAnchors = [
    ...document.querySelectorAll<HTMLAnchorElement>('[data-prefetch-scope="pager"] a[href]'),
  ].map((anchor) => snapshotAnchor(anchor));

  const navbarAnchors = [
    ...document.querySelectorAll<HTMLAnchorElement>('[data-prefetch-scope="navbar"] a[href]'),
  ]
    .filter((anchor) => isElementVisible(anchor))
    .map((anchor) => snapshotAnchor(anchor));

  const sidebarNav = document.querySelector('[data-prefetch-scope="sidebar"]');
  const sidebarAnchors =
    sidebarNav !== null && isElementVisible(sidebarNav)
      ? [...sidebarNav.querySelectorAll<HTMLAnchorElement>("a[href]")].map((anchor) =>
          snapshotAnchor(anchor),
        )
      : [];

  const contentRoot = selectContentRoot((selector) => document.querySelector(selector));
  const contentAnchors =
    contentRoot !== null
      ? [...contentRoot.querySelectorAll<HTMLAnchorElement>("a[href]")].map((anchor) =>
          snapshotAnchor(anchor, true),
        )
      : [];

  return orderTargetsFromScopes(
    {
      pager: pagerAnchors,
      navbar: navbarAnchors,
      sidebar: sidebarAnchors,
      content: contentAnchors,
    },
    currentUrl,
  );
}

export interface PagePrefetchController {
  /** Schedules an idle prefetch pass for the current page's priority links. */
  scheduleForCurrentPage: () => void;
  /** Stops starting new queued prefetches when a navigation begins (without
   *  aborting an already in-flight request that the click may be awaiting). */
  cancelPendingQueue: () => void;
  /** Restores `window.fetch` and clears timers/listeners/cache. */
  teardown: () => void;
}

/** Installs the tab-scoped `__data.json` cache on `window.fetch` and returns a
 *  controller for scheduling idle background prefetches across navigations. */
export function setupPagePrefetcher(): PagePrefetchController {
  const rawFetch = window.fetch;
  const boundFetch: FetchLike = (input, init) => rawFetch.call(window, input, init);
  const cache = createDataPrefetchCache({
    baseFetch: boundFetch,
    origin: window.location.origin,
    getBaseUrl: () => window.location.href,
  });
  const installedFetch = Object.assign(
    ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      cache.fetch(input, init)) as typeof window.fetch,
    rawFetch,
  );
  window.fetch = installedFetch;

  let generation = 0;
  let cancelIdle: (() => void) | null = null;
  let pendingVisibilityRetry = false;
  let activeWarmCount = 0;
  let activeQueue: string[] = [];
  let activeQueueCursor = 0;
  const preloadedRouteFamilies = new Set<string>();

  function cancelPendingQueue(): void {
    generation += 1;
    pendingVisibilityRetry = false;
    activeQueue = [];
    activeQueueCursor = 0;
    if (cancelIdle !== null) {
      cancelIdle();
      cancelIdle = null;
    }
  }

  function isBackgroundPrefetchBlocked(): boolean {
    const navConnection = (navigator as Navigator & { connection?: NetworkInformationLike })
      .connection;
    return shouldSkipBackgroundPrefetch(navConnection);
  }

  function pumpQueue(): void {
    while (activeWarmCount < PREFETCH_CONCURRENCY && activeQueueCursor < activeQueue.length) {
      if (document.visibilityState === "hidden") {
        activeQueue = [];
        activeQueueCursor = 0;
        pendingVisibilityRetry = true;
        return;
      }
      if (isBackgroundPrefetchBlocked()) {
        activeQueue = [];
        activeQueueCursor = 0;
        return;
      }
      const nextUrl = activeQueue[activeQueueCursor];
      activeQueueCursor += 1;
      activeWarmCount += 1;
      void cache
        .warm(nextUrl)
        .catch(() => undefined)
        .finally(() => {
          activeWarmCount -= 1;
          pumpQueue();
        });
    }
  }

  function runPrefetchPass(runGen: number): void {
    if (runGen !== generation) return;
    if (document.visibilityState === "hidden") {
      pendingVisibilityRetry = true;
      return;
    }
    pendingVisibilityRetry = false;

    if (isBackgroundPrefetchBlocked()) return;

    const currentUrl = new URL(window.location.href);
    const dePath = deLocalizeUrl(currentUrl).pathname;
    // Never run background public prefetching inside private/local preview shells.
    if (isPrivateShellPath(dePath)) {
      return;
    }

    const targets = collectOrderedTargets(currentUrl);
    if (targets.length === 0) return;

    // Warm one route JS chunk per distinct route family (tiny cached modules,
    // never touches SvelteKit's `load_cache`).
    let codeCount = 0;
    for (const target of targets) {
      if (runGen !== generation) return;
      if (codeCount >= MAX_PRELOAD_CODE_ROUTES) break;
      if (preloadedRouteFamilies.has(target.routeFamily)) continue;
      preloadedRouteFamilies.add(target.routeFamily);
      codeCount += 1;
      void preloadCode(target.pathname).catch(() => undefined);
    }

    // Queue up to `MAX_PREFETCH_PER_PAGE` uncached `__data.json` URLs and drain
    // them through the shared concurrency pool so rapid navigations never stack
    // more than `PREFETCH_CONCURRENCY` background requests in flight.
    const dataQueue: string[] = [];
    for (const target of targets) {
      if (target.kind !== "data") continue;
      if (cache.shouldSkipWarm(target.dataUrl)) continue;
      dataQueue.push(target.dataUrl);
      if (dataQueue.length >= MAX_PREFETCH_PER_PAGE) break;
    }

    activeQueue = dataQueue;
    activeQueueCursor = 0;
    pumpQueue();
  }

  function scheduleForCurrentPage(): void {
    cancelPendingQueue();
    const runGen = generation;

    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(
        () => {
          cancelIdle = null;
          runPrefetchPass(runGen);
        },
        { timeout: IDLE_TIMEOUT_MS },
      );
      cancelIdle = () => {
        window.cancelIdleCallback(id);
      };
    } else {
      const id = window.setTimeout(() => {
        cancelIdle = null;
        runPrefetchPass(runGen);
      }, FALLBACK_IDLE_DELAY_MS);
      cancelIdle = () => {
        window.clearTimeout(id);
      };
    }
  }

  function onVisibilityChange(): void {
    if (document.visibilityState === "visible" && pendingVisibilityRetry) {
      pendingVisibilityRetry = false;
      scheduleForCurrentPage();
    }
  }

  document.addEventListener("visibilitychange", onVisibilityChange);

  function teardown(): void {
    cancelPendingQueue();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    cache.clear();
    if (window.fetch === installedFetch) {
      window.fetch = rawFetch;
    }
  }

  return {
    scheduleForCurrentPage,
    cancelPendingQueue,
    teardown,
  };
}
