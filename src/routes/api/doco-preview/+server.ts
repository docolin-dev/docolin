import { error, json } from "@sveltejs/kit";
import { eq } from "drizzle-orm";
import { dev } from "$app/environment";
import type { RequestHandler } from "./$types";
import { db } from "$lib/server/db";
import { versions } from "$lib/server/db/schema";
import { fromLtree } from "$lib/server/db/schema/types";
import { resolveDocoIdentity, resolveProjectBySlug } from "$lib/server/doco-resolve";
import {
  canonicalDocoPreviewSearch,
  encodeDocoUrlPath,
  parseDocoPreviewTarget,
  pathFromSourcePath,
  rawUrlSearch,
  rebuildPathInSource,
} from "$lib/doco-urls";

// Title + description for an internal doco link, driving the link hovercards in the
// doco viewer. Public metadata (the rendered page is already public), so the response
// is edge-cacheable like the page itself.
export interface DocoPreview {
  title: string;
  description: string | null;
  kind: string;
}

// Latest-version metadata is mutable-but-cacheable: revalidate in the browser, cache
// a day at the edge, serve stale for a week while refreshing (same shape as the page).
const CACHE_PREVIEW = "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800";
const CACHE_NON_CANONICAL = "private, no-store";

export const GET: RequestHandler = async ({ url, setHeaders }) => {
  const parsed = parseDocoPreviewTarget(url.searchParams.get("url"));
  if (!parsed.ok) error(parsed.status);
  const { orgSlug, projectSlug, pathFromProjectRoot: path } = parsed;

  // Dev playground: resolve from the local pango registry (never in the database).
  if (dev && orgSlug === "pangos" && projectSlug === "jungle-gym") {
    const { PANGO_PAGES } = await import("../../[org=org]/[project]/[...path]/pango/pages.ts");
    const page = PANGO_PAGES.find((candidate) => candidate.slug === path);
    if (page === undefined) error(404);
    setHeaders({ "cache-control": "no-store" });
    return json({
      title: page.title,
      description: page.description,
      kind: "pango/jungle-gym",
    } satisfies DocoPreview);
  }

  const proj = await resolveProjectBySlug(orgSlug, projectSlug);
  if (proj === null) error(404);
  const expectedPathInSource = rebuildPathInSource(path, proj.subpath);
  const idRow = await resolveDocoIdentity(proj.gitSourceId, expectedPathInSource);
  const versionId = idRow?.latestPublishedVersionId ?? null;
  if (versionId === null) error(404);

  const rows = await db
    .select({ title: versions.title, description: versions.description, kind: versions.kind })
    .from(versions)
    .where(eq(versions.id, versionId))
    .limit(1);
  if (rows.length === 0) error(404);

  const canonicalPath = pathFromSourcePath(
    idRow?.pathInSource ?? expectedPathInSource,
    proj.subpath,
  );
  const canonicalBasePath = `/${proj.orgSlug}/${proj.projectSlug}/${encodeDocoUrlPath(canonicalPath)}`;
  const canonicalSearch = canonicalDocoPreviewSearch(canonicalBasePath);
  const isCanonical = url.pathname === "/api/doco-preview" && rawUrlSearch(url) === canonicalSearch;
  setHeaders({
    "cache-control": isCanonical ? CACHE_PREVIEW : CACHE_NON_CANONICAL,
  });
  return json({
    title: rows[0].title,
    description: rows[0].description,
    kind: fromLtree(rows[0].kind),
  } satisfies DocoPreview);
};
