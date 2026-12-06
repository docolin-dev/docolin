import { baseLocale, locales } from "$paraglide/runtime";
import { SITE_URL } from "$lib/site";
import { slugify } from "$lib/slug";

// Shared mapping between a doco's `path_in_source` (filesystem path inside the
// git repo) and its public URL `path-from-project-root`. The viewer needs the
// inverse direction; the sync engine's cache-purge needs the forward direction.
// One module, one set of rules, so the two never drift out of sync.

// Strip leading + trailing slashes from a subpath. Treat null / empty the
// same: no subpath in effect.
function normalizeSubpath(subpath: string | null): string {
  if (subpath === null || subpath.length === 0) return "";
  let s = subpath;
  if (s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

// `docs/intro.md` (with subpath "docs") → `intro`
// `guides/install.md` (no subpath)      → `guides/install`
// `devtools/mcp.mdx` (Mintlify import)  → `devtools/mcp`
// `README.md` (no subpath)              → `README`
export function pathFromSourcePath(pathInSource: string, subpath: string | null): string {
  const sub = normalizeSubpath(subpath);
  let out = pathInSource;
  if (sub.length > 0 && out.startsWith(`${sub}/`)) {
    out = out.slice(sub.length + 1);
  }
  return stripDocExtension(out);
}

// Drops a trailing `.md` or `.mdx` (Mintlify imports) extension, case-insensitive.
export function stripDocExtension(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".mdx")) return path.slice(0, -4);
  if (lower.endsWith(".md")) return path.slice(0, -3);
  return path;
}

// Inverse direction. `intro` (subpath "docs") → `docs/intro.md`.
export function rebuildPathInSource(urlPath: string, subpath: string | null): string {
  const sub = normalizeSubpath(subpath);
  const base = sub.length > 0 ? `${sub}/${urlPath}` : urlPath;
  return `${base}.md`;
}

/** A specific version selected by a URL @-suffix. */
export type VersionRef =
  | { kind: "number"; value: number }
  | { kind: "sha"; value: string }
  | { kind: "tag"; value: string };

export function isAllDigits(s: string): boolean {
  if (s.length === 0) return false;
  for (const c of s) {
    if (c < "0" || c > "9") return false;
  }
  return true;
}

function isAllHexLower(s: string): boolean {
  if (s.length === 0) return false;
  for (const c of s) {
    const isDigit = c >= "0" && c <= "9";
    const isHexLetter = c >= "a" && c <= "f";
    if (!isDigit && !isHexLetter) return false;
  }
  return true;
}

// Tag-shaped: lowercase/uppercase letters, digits, and the characters git tag
// names commonly use (`. - _ + /`). Tight enough that prose containing a
// literal `@` is not mis-parsed as a tag.
function isTagShaped(s: string): boolean {
  if (s.length === 0 || s.length > 100) return false;
  for (const c of s) {
    const isLower = c >= "a" && c <= "z";
    const isUpper = c >= "A" && c <= "Z";
    const isDigit = c >= "0" && c <= "9";
    const isPunct = c === "." || c === "-" || c === "_" || c === "+" || c === "/";
    if (!isLower && !isUpper && !isDigit && !isPunct) return false;
  }
  return true;
}

// Splits a URL path into (path, versionRef). The version ref is recognized when
// the @-suffix is unambiguously a versionNumber (all digits), a commit SHA
// prefix (4+ lowercase hex chars), or a tag-shaped string the route can look up
// against versions.versionTag. Anything else stays in the path so paths
// containing a literal `@` aren't silently truncated. Shared by the doco
// viewer, the raw routes, and the MCP fetch tool.
export function parseVersionRef(urlPath: string): {
  pathPart: string;
  versionRef: VersionRef | null;
} {
  const at = urlPath.lastIndexOf("@");
  if (at === -1 || at === urlPath.length - 1) return { pathPart: urlPath, versionRef: null };
  const suffix = urlPath.slice(at + 1);
  const before = urlPath.slice(0, at);

  if (isAllDigits(suffix)) {
    const n = Number.parseInt(suffix, 10);
    if (Number.isFinite(n) && n > 0) {
      return { pathPart: before, versionRef: { kind: "number", value: n } };
    }
  }
  if (suffix.length >= 4 && suffix.length <= 40 && isAllHexLower(suffix)) {
    return { pathPart: before, versionRef: { kind: "sha", value: suffix } };
  }
  if (isTagShaped(suffix)) {
    return { pathPart: before, versionRef: { kind: "tag", value: suffix } };
  }
  return { pathPart: urlPath, versionRef: null };
}

/** Percent-encodes each `/`-separated path segment with `encodeURIComponent`,
 *  matching the `/og/...` image URLs built in `+layout.svelte` so sync purges
 *  and OG card cache keys stay byte-for-byte identical. */
export function encodePathSegments(raw: string): string {
  return raw
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** Encodes a doco path-from-project-root for URL pathnames using WHATWG URL
 *  serialization (matching browsers and SvelteKit): percent-encodes `#`, `?`,
 *  `%`, `\\`, spaces, and non-ASCII bytes while preserving URL-safe path
 *  characters like `/`, `+`, and `@`. */
export function encodeDocoUrlPath(rawPath: string): string {
  const url = new URL(SITE_URL);
  url.pathname = `/${rawPath.replaceAll("%", "%25").replaceAll("\\", "%5C")}`;
  return url.pathname.slice(1);
}

/** Canonical de-localized SvelteKit `__data.json` pathname for a latest doco
 *  (mirrors SvelteKit's `add_data_suffix`: `.html` -> `.html__data.json`,
 *  all others -> `/__data.json`). Shared by `publicLatestUrls` and viewer
 *  cache admission so sync purges and edge cache keys stay in lockstep. */
export function canonicalDocoDataPathname(args: {
  orgSlug: string;
  projectSlug: string;
  pathFromProjectRoot: string;
}): string {
  const encodedPath = encodeDocoUrlPath(args.pathFromProjectRoot);
  const basePath = `/${args.orgSlug}/${args.projectSlug}/${encodedPath}`;
  return encodedPath.endsWith(".html") ? `${basePath}__data.json` : `${basePath}/__data.json`;
}

/** Canonical query string for `/api/doco-preview`, shared by `popovers.ts`,
 *  `publicLatestUrls`, and `/api/doco-preview/+server.ts` so client fetches,
 *  edge cache admission, and sync purges agree byte-for-byte (including WHATWG
 *  URL query serialization such as `'` -> `%27`). */
export function canonicalDocoPreviewSearch(basePath: string): string {
  return new URL(`/api/doco-preview?url=${encodeURIComponent(basePath)}`, SITE_URL).search;
}

export type ParseDocoPreviewResult =
  | { ok: true; orgSlug: string; projectSlug: string; pathFromProjectRoot: string }
  | { ok: false; status: 400 | 404 };

/** Parses and percent-decodes the `url` query parameter of `/api/doco-preview`.
 *  Client links and `publicLatestUrls` pass a WHATWG-encoded pathname inside
 *  `?url=...`; `URLSearchParams.get` decodes the query layer once, and this
 *  decodes each path segment once back to the raw `pathFromProjectRoot`. */
export function parseDocoPreviewTarget(rawUrlParam: string | null): ParseDocoPreviewResult {
  if (!rawUrlParam?.startsWith("/")) return { ok: false, status: 400 };
  const rawParts = rawUrlParam
    .slice(1)
    .split("/")
    .filter((part) => part.length > 0);
  // A doco link is /{org}/{project}/{path}; anything shorter isn't one.
  if (rawParts.length < 3) return { ok: false, status: 404 };

  const decodedParts: string[] = [];
  for (const segment of rawParts) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return { ok: false, status: 400 };
    }
    if (decoded.length === 0 || decoded.includes("/")) {
      return { ok: false, status: 400 };
    }
    decodedParts.push(decoded);
  }
  const [orgSlug, projectSlug, ...rest] = decodedParts;
  return { ok: true, orgSlug, projectSlug, pathFromProjectRoot: rest.join("/") };
}

// Public URLs for one doco across every locale paraglide is configured for,
// plus its locale-independent cached derivatives (OG card, hovercard preview,
// raw markdown). Used by the cache purger so a content change invalidates every
// edge-cached variant of the latest URL. Mirrors SvelteKit's `add_data_suffix`
// rule (`.html` paths use `.html__data.json`; all others use `/__data.json`).
// Because the root layout has no `+layout.server.ts`, client navigations and
// hover preloads always append `?x-sveltekit-invalidated=01`, and the viewer
// only edge-caches data requests matching that exact canonical pathname and
// query string.
export function publicLatestUrls(args: {
  orgSlug: string;
  projectSlug: string;
  pathFromProjectRoot: string;
}): string[] {
  const encodedPath = encodeDocoUrlPath(args.pathFromProjectRoot);
  const basePath = `/${args.orgSlug}/${args.projectSlug}/${encodedPath}`;
  const dataPath = canonicalDocoDataPathname(args);
  const ogPath = encodePathSegments(
    `${args.orgSlug}/${args.projectSlug}/${args.pathFromProjectRoot}`,
  );
  const urls: string[] = [];
  for (const loc of locales) {
    const prefix = loc === baseLocale ? "" : `/${loc}`;
    urls.push(
      `${SITE_URL}${prefix}${basePath}`,
      `${SITE_URL}${prefix}${dataPath}?x-sveltekit-invalidated=01`,
    );
  }
  urls.push(
    `${SITE_URL}/og/doco/${ogPath}`,
    `${SITE_URL}/api/doco-preview${canonicalDocoPreviewSearch(basePath)}`,
    `${SITE_URL}/raw${basePath}`,
  );
  return urls;
}

// Canonical URL ref for a discussion: "{number}-{title-slug}", or just the
// number when the title has no sluggable characters. The number is what the
// route resolves on; the slug is SEO sugar (regenerated from the title, stale
// slugs 301 to this canonical form).
export function discussionRef(number: number, title: string): string {
  const slug = slugify(title);
  return slug.length > 0 ? `${String(number)}-${slug}` : String(number);
}

// Parses the leading integer of a discussion URL ref ("12-some-slug" -> 12).
// Returns null when there's no leading positive integer. No regex (CLAUDE.md 3.8).
export function parseDiscussionNumber(ref: string): number | null {
  let digits = "";
  for (const c of ref) {
    if (c >= "0" && c <= "9") digits += c;
    else break;
  }
  if (digits.length === 0) return null;
  const n = Number.parseInt(digits, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Extracts the raw query portion of a `URL`, preserving a bare trailing `?`
 *  (unlike `url.search`, which normalizes `?` to `""`). */
export function rawUrlSearch(url: URL): string {
  const afterOrigin = url.href.slice(url.origin.length);
  const hashIdx = afterOrigin.indexOf("#");
  const pathAndQuery = hashIdx === -1 ? afterOrigin : afterOrigin.slice(0, hashIdx);
  const queryIdx = pathAndQuery.indexOf("?");
  return queryIdx === -1 ? "" : pathAndQuery.slice(queryIdx);
}

/** True only for a canonical lowercase hyphenated 36-character UUID
 *  (`8-4-4-4-12`). Prevents non-canonical Postgres UUID spellings (uppercase,
 *  unhyphenated, `{...}`) from entering the public edge cache unpurged. */
export function isCanonicalUuid(value: string): boolean {
  if (value.length !== 36) return false;
  for (let i = 0; i < 36; i += 1) {
    const c = value[i];
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      if (c !== "-") return false;
    } else {
      const isDigit = c >= "0" && c <= "9";
      const isLowerHex = c >= "a" && c <= "f";
      if (!isDigit && !isLowerHex) return false;
    }
  }
  return true;
}

/** True when `pathname` equals one of the localized canonical pathnames emitted
 *  by our purgers (bare `canonicalBasePath` for `baseLocale`, `/{loc}${canonicalBasePath}`
 *  for non-base locales). Rejects explicit `/en/...` and non-canonical encodings. */
export function isCanonicalLocalizedPathname(pathname: string, canonicalBasePath: string): boolean {
  for (const loc of locales) {
    const prefix = loc === baseLocale ? "" : `/${loc}`;
    if (pathname === `${prefix}${canonicalBasePath}`) return true;
  }
  return false;
}

// Canonical status query strings shared by the discussion list HTML route, the
// raw discussion list endpoint, and `discussionUrls` purges. Non-canonical
// query strings stay `private, no-store` so writes always purge every cached key.
export const DISCUSSION_LIST_CANONICAL_QUERIES = [
  "",
  "?status=open",
  "?status=closed",
  "?status=all",
] as const;

export function isCanonicalDiscussionListSearch(search: string): boolean {
  return (DISCUSSION_LIST_CANONICAL_QUERIES as readonly string[]).includes(search);
}

/** True only when a discussion thread request uses the canonical slug ref and
 *  no query string, matching the exact keys `discussionUrls` purges. */
export function isCanonicalDiscussionThreadRequest(
  requestRef: string,
  canonicalRef: string,
  requestSearch: string,
): boolean {
  return requestRef === canonicalRef && requestSearch.length === 0;
}

export type DiscussionEditKind = "discussion" | "reply";

/** Public edit-history endpoint URL for a discussion post or reply, used when
 *  purging after an edit or when an edit-history version is hidden. */
export function discussionEditHistoryUrl(kind: DiscussionEditKind, id: string): string {
  return `${SITE_URL}/api/discussions/edits/${kind}/${encodeURIComponent(id)}`;
}

// Public discussion URLs across every locale plus raw markdown endpoints, for
// cache purging after a discussion write. `ref` omitted purges the per-doco
// thread list (including status filter tabs) and the raw doco markdown (which
// embeds discussion counts); supplied (the canonical "{number}-{slug}") purges
// the single thread page and its raw markdown view.
export function discussionUrls(args: {
  orgSlug: string;
  projectSlug: string;
  pathFromProjectRoot: string;
  ref?: string;
}): string[] {
  const encodedPath = encodeDocoUrlPath(args.pathFromProjectRoot);
  const docoRawPath = `${args.orgSlug}/${args.projectSlug}/${encodedPath}`;
  const base = `${docoRawPath}/discussions`;
  const urls: string[] = [];

  if (args.ref === undefined) {
    for (const loc of locales) {
      const prefix = loc === baseLocale ? "" : `/${loc}`;
      for (const query of DISCUSSION_LIST_CANONICAL_QUERIES) {
        urls.push(`${SITE_URL}${prefix}/${base}${query}`);
      }
    }
    for (const query of DISCUSSION_LIST_CANONICAL_QUERIES) {
      urls.push(`${SITE_URL}/raw/${base}${query}`);
    }
    // `/raw/{org}/{project}/{path}` embeds `discussions.total` and `answered`.
    urls.push(`${SITE_URL}/raw/${docoRawPath}`);
    return urls;
  }

  const encodedRef = encodeURIComponent(args.ref);
  for (const loc of locales) {
    const prefix = loc === baseLocale ? "" : `/${loc}`;
    urls.push(`${SITE_URL}${prefix}/${base}/${encodedRef}`);
  }
  urls.push(`${SITE_URL}/raw/${base}/${encodedRef}`);
  return urls;
}
