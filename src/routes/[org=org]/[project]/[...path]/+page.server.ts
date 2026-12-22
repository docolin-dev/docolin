import { signAnalyticsToken } from "$lib/server/analytics-token";
import { env } from "$env/dynamic/private";
import { error, fail } from "@sveltejs/kit";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { dev } from "$app/environment";
import type { Actions, PageServerLoad } from "./$types";
import { db } from "$lib/server/db";
import { docos as docosTable, versions } from "$lib/server/db/schema";
import { fromLtree } from "$lib/server/db/schema/types";
import {
  renderMarkdown,
  extractDocoToc,
  extractReadingMinutes,
  extractExcerpt,
} from "$lib/server/markdown";
import {
  DOCO_CACHE_DATA_REQUEST,
  docoViewerCacheControl,
  resolveProjectDoco,
  resolveProjectDocoVersion,
} from "$lib/server/doco-resolve";
import { fileDeletionRequest, submitReport } from "$lib/server/moderation";
import {
  PROJECT_INDEX_PATH,
  canonicalDocoDataPathnames,
  canonicalDocoPagePathnames,
  docoPublicPath,
  encodeDocoUrlPath,
  isUuid,
  pathFromSourcePath,
  rawUrlSearch,
  rebuildPathInSource,
  stripDocExtension,
  parseVersionRef,
} from "$lib/doco-urls";
import { resolveAuthors, type ResolvedAuthor } from "$lib/server/authors";
import type { DocoViewData, ResolvedNavLink } from "$lib/doco/viewer-data";
import { resolveLink, splitFragment } from "$lib/doco/resolve-link";
import { isRelativePath, resolveRelativePath } from "$lib/sync/path-resolve";
import { recordStamp, retractStamp } from "$lib/verification/ingest";
import { stampNetworkBucket } from "$lib/server/stamp-bucket";
import type { StampOutcome } from "$lib/verification/score";
import { LIMITS } from "$lib/limits";
// Dev-only markdown playground registry, shared with the link-preview endpoint.
import { PANGO_PAGES, PANGO_SITEMAP } from "./pango/pages.ts";

// Public doco viewer. URL shape per docs/frontmatter-format.md:
//   /{org-or-user}/{project}/{path-from-project-root}
//
// The `path` rest parameter captures `path-from-project-root`. We match the
// file's `path_in_source` (subpath prefix + path + .md/.mdx) directly against
// the joined project + git_source + doco + version rows in one query.

// Cache policy (implemented in docoViewerCacheControl). Both HTML and
// SvelteKit `__data.json` payloads are session-independent (the navbar's
// per-user widgets hydrate from /api/session client-side, see CLAUDE.md
// "Cache-first arch"), so responses are safe to share across all readers:
//   - Full 40-char commit SHA (`...@{40-hex}`) HTML matching a single doco row:
//     pins one immutable revision; browser + edge cache forever, no revalidation.
//   - Latest, numeric versions, tags, short SHA prefixes, and SHAs shared by
//     both `.md` and `.mdx` siblings (HTML): browsers always revalidate
//     (`max-age=0`, never `immutable`) while the edge caches for a day with
//     7-day SWR.
//   - `__data.json` requests: never `immutable`; only the canonical
//     `?x-sveltekit-invalidated=01` query string (matching `publicLatestUrls`)
//     is edge-cached (1d + 7d SWR for latest, 5m + 1h SWR for explicit version
//     refs). Trailing-slash or extra-query data requests stay `private, no-store`.
//   - `setHeaders` runs strictly after all DB and rendering awaits succeed so a
//     transient failure on `__data.json` (which SvelteKit serializes with HTTP
//     200) can never be cached at the edge.

export const load: PageServerLoad = async ({ params, request, url, setHeaders, isDataRequest }) => {
  // Pango's jungle gym: a dev-only markdown playground. Renders pages from local
  // files instead of the database, split across a sidebar sitemap, so markdown
  // rendering can be iterated live with one source of truth. Never reachable in
  // production. Inlined (not a helper) so the load's own return type covers it.
  if (dev && params.org === "pangos" && params.project === "jungle-gym") {
    // Bare /pangos/jungle-gym shows the first page; otherwise the path is the slug.
    const slug = params.path === "" ? PANGO_PAGES[0].slug : params.path;
    const page = PANGO_PAGES.find((candidate) => candidate.slug === slug);
    if (page === undefined) error(404);
    setHeaders({ "cache-control": isDataRequest ? DOCO_CACHE_DATA_REQUEST : "no-store" });
    const now = new Date().toISOString();
    // Three authors on purpose, one per byline branch: a docolin user (links
    // to their profile), an external author with a URL (links out), and a
    // plain external name. Also exercises the ", " and " & " separators.
    const playgroundAuthors: ResolvedAuthor[] = [
      {
        kind: "user",
        userId: "playground-user",
        handle: "imgajeed",
        displayName: "Oliver Seifert",
        deleted: false,
      },
      {
        kind: "external",
        name: "Ada Externling",
        username: "ada",
        url: "https://example.com/ada",
      },
      { kind: "external", name: "Pango", username: null, url: null },
    ];
    return {
      // Dev-only local-file playground: no DB row backs these pages, so the viewer
      // must skip every doco-id-keyed API call (capabilities, etc.). Their synthetic
      // ids aren't valid UUIDs and would 500 the query, but more to the point the
      // gym should never touch the database at all.
      playground: true,
      // Keep metaDescription present on both load branches so the route's
      // PageData is a uniform shape (the playground just mirrors its description).
      metaDescription: page.description,
      org: { slug: "pangos", displayName: "Pango" },
      project: { slug: "jungle-gym", displayName: "Pango's jungle gym" },
      gitSource: { repoUrl: "", defaultBranch: "main" },
      pathInSource: null,
      doco: {
        id: `pango-jungle-gym-${page.slug}`,
        versionId: `pango-jungle-gym-${page.slug}-v1`,
        title: page.title,
        description: page.description,
        kind: "pango/jungle-gym",
        type: "reference" as const,
        status: "stable" as const,
        difficulty: null,
        timeEstimateMinMinutes: null,
        timeEstimateMaxMinutes: null,
        language: "en",
        appliesTo: [] as string[],
        deletedAt: null,
        bodyText: page.content,
        bodyHtml: await renderMarkdown(page.content),
        toc: extractDocoToc(page.content),
        readingMinutes: extractReadingMinutes(page.content),
        prevNav: null,
        nextNav: null,
        sitemap: PANGO_SITEMAP,
        authors: playgroundAuthors,
        verifiedCount: 0,
        pangoScore: null,
        lastConfirmedAt: null,
        versionNumber: 1,
        commitSha: null,
        versionTag: null,
        pathFromProjectRoot: page.slug,
        publishedAt: now,
        versions: [
          {
            versionNumber: 1,
            commitSha: null,
            versionTag: null,
            publishedAt: now,
            verifiedCount: 0,
            pangoScore: null,
          },
        ],
      },
    } satisfies DocoViewData;
  }

  // Bare `/{org}/{project}` (empty rest param) resolves the project-root
  // `index.md` / `index.mdx` doco in place. Optional @-suffix selects a specific
  // version: `path@123` for a numeric versionNumber, `path@abc1234` (4+ hex
  // chars) for a commit SHA prefix. Truncated SHAs are allowed as long as
  // exactly one version matches.
  const effectivePath = params.path === "" ? PROJECT_INDEX_PATH : params.path;
  const { pathPart, versionRef } = parseVersionRef(effectivePath);

  // Round trip 1: resolve org + project + git_source + one deterministic doco
  // identity (CTE) + requested version in one query. Latest URLs require
  // versions.docoId = docoId AND versions.id = latestPublishedVersionId;
  // versioned URLs fetch up to 2 rows to reject ambiguous short SHA prefixes.
  const docoRows = await resolveProjectDocoVersion(
    params.org,
    params.project,
    pathPart,
    versionRef,
  );

  // 0 rows = missing project, doco, or version. 2 rows on a versioned URL =
  // ambiguous SHA prefix; ask for more characters by 404-ing.
  if (docoRows.length !== 1) error(404);
  const doco = docoRows[0];

  // Compute path-from-project-root for the versioned-URL form in the dropdown.
  const pathFromProjectRoot = pathFromSourcePath(doco.pathInSource ?? "", doco.subpath);

  const navCtx: NavLinkContext = {
    orgSlug: doco.orgSlug,
    projectSlug: doco.projectSlug,
    gitSourceId: doco.gitSourceId,
    subpath: doco.subpath,
    currentPathInSource: doco.pathInSource ?? "",
    repoUrl: doco.repoUrl,
    commitSha: doco.commitSha,
    defaultBranch: doco.defaultBranch,
  };

  // Round trip 2: all remaining DB lookups (authors, version dropdown, batched
  // prev/next targets) run in parallel alongside markdown rendering.
  const [resolvedAuthors, versionRows, [prevNav, nextNav], bodyHtml] = await Promise.all([
    resolveAuthors(doco.authors),
    db
      .select({
        versionNumber: versions.versionNumber,
        commitSha: versions.commitSha,
        versionTag: versions.versionTag,
        publishedAt: versions.publishedAt,
        verifiedCount: versions.verificationStampCount,
        pangoScore: versions.verificationScore,
      })
      .from(versions)
      .where(eq(versions.docoId, doco.docoId))
      .orderBy(desc(versions.versionNumber)),
    resolveNavLinks(doco.prevLink, doco.nextLink, navCtx),
    renderMarkdown(doco.bodyText, doco.language),
  ]);

  const toc = extractDocoToc(doco.bodyText);
  const readingMinutes = extractReadingMinutes(doco.bodyText);

  // Meta-description fallback: when the author gave no frontmatter description
  // (missing, or blank/whitespace, which the schema allows), derive a plain-text
  // excerpt from the body so the doco still ships a real description to crawlers
  // and social cards. Empty on both sides -> null so the head omits the tag
  // rather than emitting an empty one.
  const trimmedDescription = doco.description?.trim() ?? "";
  const metaDescription =
    trimmedDescription.length > 0 ? trimmedDescription : extractExcerpt(doco.bodyText) || null;

  // Set cache headers only after every DB query and markdown render succeeds:
  // SvelteKit answers failed `__data.json` loads with HTTP 200 and preserves
  // any earlier `setHeaders`, which would edge-cache transient errors.
  const requestUrl = new URL(request.url);
  const canonicalCoords = {
    orgSlug: doco.orgSlug,
    projectSlug: doco.projectSlug,
    pathFromProjectRoot,
  };
  setHeaders({
    "cache-control": docoViewerCacheControl(
      versionRef,
      isDataRequest,
      doco.matchingDocoCount,
      requestUrl.search,
      requestUrl.pathname,
      canonicalDocoDataPathnames(canonicalCoords),
      {
        pagePathname: url.pathname,
        pageSearch: rawUrlSearch(url),
        expectedLatestPagePathnames: canonicalDocoPagePathnames(canonicalCoords),
      },
    ),
  });

  return {
    playground: false,
    metaDescription,
    org: { slug: doco.orgSlug, displayName: doco.orgDisplayName },
    project: {
      slug: doco.projectSlug,
      displayName: doco.projectDisplayName,
    },
    // Source coordinates needed by the viewer to build the "Edit on GitHub"
    // affordance. Discussions URL is a docolin route, not a git host one, so
    // it doesn't need anything from here. pathInSource on doco below carries
    // the file path for the GitHub editor.
    gitSource: {
      repoUrl: doco.repoUrl,
      defaultBranch: doco.defaultBranch,
      notSyncedSince:
        versionRef === null && doco.syncPausedAt !== null
          ? (doco.lastSyncedAt?.toISOString() ?? null)
          : null,
    },
    pathInSource: doco.pathInSource,
    doco: {
      analyticsToken: signAnalyticsToken(doco.docoId, doco.versionId, doco.projectId, env),
      id: doco.docoId,
      // The displayed version's id, so the viewer's moderation menu can report
      // or request deletion of this exact version.
      versionId: doco.versionId,
      title: doco.title,
      description: doco.description,
      kind: fromLtree(doco.kind),
      type: doco.type,
      status: doco.status,
      difficulty: doco.difficulty,
      timeEstimateMinMinutes: doco.timeEstimateMinMinutes,
      timeEstimateMaxMinutes: doco.timeEstimateMaxMinutes,
      language: doco.language,
      appliesTo: doco.appliesTo,
      deletedAt: doco.deletedAt?.toISOString() ?? null,
      bodyText: doco.bodyText,
      bodyHtml,
      toc,
      readingMinutes,
      prevNav,
      nextNav,
      sitemap: doco.sitemap,
      authors: resolvedAuthors,
      verifiedCount: doco.verifiedCount,
      pangoScore: doco.pangoScore,
      lastConfirmedAt: doco.lastConfirmedAt?.toISOString() ?? null,
      versionNumber: doco.versionNumber,
      commitSha: doco.commitSha,
      versionTag: doco.versionTag,
      pathFromProjectRoot,
      publishedAt: doco.publishedAt.toISOString(),
      versions: versionRows.map((v) => ({
        versionNumber: v.versionNumber,
        commitSha: v.commitSha,
        versionTag: v.versionTag,
        publishedAt: v.publishedAt.toISOString(),
        verifiedCount: v.verifiedCount,
        pangoScore: v.pangoScore,
      })),
    },
  } satisfies DocoViewData;
};

interface NavLinkContext {
  orgSlug: string;
  projectSlug: string;
  gitSourceId: string;
  subpath: string | null;
  currentPathInSource: string;
  // For routing a prev/next link through resolveLink: a non-doco target
  // resolves to the forge file, pinned to this doco's synced commit.
  repoUrl: string;
  commitSha: string | null;
  defaultBranch: string;
}

function navCandidatePaths(raw: string | null, ctx: NavLinkContext): string[] {
  if (raw === null) return [];
  // Ground truth at read time: does this point at an existing doco in this
  // project? The DB is more accurate than an extension heuristic and handles
  // `.md` and Mintlify `.mdx` alike. Compute candidate source paths for
  // relative and same-project-absolute links (resolveRelativePath preserves
  // explicit extensions, while extensionless website paths check both `.md`
  // and `.mdx`).
  const { path: pathPart } = splitFragment(raw);
  const projectRoot = `/${ctx.orgSlug}/${ctx.projectSlug}`;
  const sameProjectPrefix = `${projectRoot}/`;
  if (isRelativePath(pathPart)) {
    return [resolveRelativePath(ctx.currentPathInSource, pathPart)];
  }
  let stem: string | null = null;
  if (pathPart === projectRoot) {
    stem = PROJECT_INDEX_PATH;
  } else if (pathPart.startsWith(sameProjectPrefix)) {
    const rest = pathPart.slice(sameProjectPrefix.length);
    stem = rest.length === 0 ? PROJECT_INDEX_PATH : rest;
  }
  if (stem === null) return [];
  const mdPath = rebuildPathInSource(stem, ctx.subpath);
  const base = stripDocExtension(mdPath);
  return [`${base}.md`, `${base}.mdx`];
}

function fallbackNavLink(raw: string, ctx: NavLinkContext): ResolvedNavLink {
  // Not an existing doco: route through the shared link model so a relative repo
  // file becomes a forge link (pinned to the commit) and external / soft kind
  // URLs pass through. allowMdx tracks the project type (a Mintlify project's
  // docos are .mdx), inferred from this doco's own extension.
  return {
    kind: "raw",
    href: resolveLink(raw, {
      docoPath: ctx.currentPathInSource,
      subpath: ctx.subpath,
      allowMdx: ctx.currentPathInSource.toLowerCase().endsWith(".mdx"),
      websiteBase: `/${ctx.orgSlug}/${ctx.projectSlug}`,
      forge: {
        kind: "repo",
        repoUrl: ctx.repoUrl,
        ref: ctx.commitSha !== null ? { commit: ctx.commitSha } : { branch: ctx.defaultBranch },
      },
    }),
  };
}

/** Resolves prev and next nav links in a single batched DB lookup (0 queries
 *  when neither link targets a doco in this project). */
async function resolveNavLinks(
  prevRaw: string | null,
  nextRaw: string | null,
  ctx: NavLinkContext,
): Promise<[ResolvedNavLink | null, ResolvedNavLink | null]> {
  const prevCandidates = navCandidatePaths(prevRaw, ctx);
  const nextCandidates = navCandidatePaths(nextRaw, ctx);
  const uniqueCandidates = [...new Set([...prevCandidates, ...nextCandidates])];

  const resolvedRows: { pathInSource: string; card: ResolvedNavLink }[] = [];
  if (uniqueCandidates.length > 0) {
    const rows = await db
      .select({
        title: versions.title,
        kind: versions.kind,
        pathInSource: docosTable.pathInSource,
      })
      .from(docosTable)
      .innerJoin(versions, eq(versions.id, docosTable.latestPublishedVersionId))
      .where(
        and(
          eq(docosTable.gitSourceId, ctx.gitSourceId),
          inArray(docosTable.pathInSource, uniqueCandidates),
        ),
      )
      .orderBy(sql`${docosTable.deletedAt} IS NOT NULL ASC`, asc(docosTable.pathInSource));
    for (const target of rows) {
      if (target.pathInSource === null) continue;
      const pathFromRoot = pathFromSourcePath(target.pathInSource, ctx.subpath);
      resolvedRows.push({
        pathInSource: target.pathInSource,
        card: {
          kind: "resolved",
          title: target.title,
          kindPath: fromLtree(target.kind),
          href: docoPublicPath(ctx.orgSlug, ctx.projectSlug, pathFromRoot),
        },
      });
    }
  }

  const pick = (raw: string | null, candidates: string[]): ResolvedNavLink | null => {
    if (raw === null) return null;
    if (candidates.length > 0) {
      const candidateSet = new Set(candidates);
      const match = resolvedRows.find((row) => candidateSet.has(row.pathInSource));
      if (match !== undefined) {
        const { fragment } = splitFragment(raw);
        return fragment.length > 0
          ? { ...match.card, href: `${match.card.href}${fragment}` }
          : match.card;
      }
    }
    return fallbackNavLink(raw, ctx);
  };

  return [pick(prevRaw, prevCandidates), pick(nextRaw, nextCandidates)];
}

function fieldStr(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === "string" ? v : "";
}

// Moderation from the viewer targets the displayed version (target_type
// "version"). Reporting a doco routes straight to platform staff; "request
// deletion" is moderator-only. Versions have no in-place hide yet, so neither
// changes the rendered page; both just file a record for the admin queue.
function isStampOutcome(value: string): value is StampOutcome {
  return value === "worked" || value === "worked_with_caveats" || value === "didnt_work";
}

interface ResolvedActionVersion {
  docoId: string;
  versionId: string;
  targetUrl: string;
}

/** Resolves the URL's doco and verifies that `submittedVersionId` belongs to
 *  it (and matches the exact pinned version when the URL carries an `@ref`).
 *  Unversioned URLs allow any version of THIS doco so a reader who had v5 open
 *  while v6 published can still stamp, retract, or report v5, without allowing
 *  cross-doco targeting. */
async function resolveDocoActionVersion(
  params: { org: string; project: string; path: string },
  submittedVersionId: string,
): Promise<ResolvedActionVersion | null> {
  if (!isUuid(submittedVersionId)) return null;

  const effectivePath = params.path === "" ? PROJECT_INDEX_PATH : params.path;
  const { pathPart, versionRef } = parseVersionRef(effectivePath);

  if (versionRef !== null) {
    const rows = await resolveProjectDocoVersion(params.org, params.project, pathPart, versionRef);
    if (rows.length !== 1) return null;
    const row = rows[0];
    if (submittedVersionId.toLowerCase() !== row.versionId) return null;
    const canonicalPath = pathFromSourcePath(
      row.pathInSource ?? rebuildPathInSource(pathPart, row.subpath),
      row.subpath,
    );
    const encodedPath = encodeDocoUrlPath(`${canonicalPath}@${String(row.versionNumber)}`);
    return {
      docoId: row.docoId,
      versionId: row.versionId,
      targetUrl: `/${row.orgSlug}/${row.projectSlug}/${encodedPath}`,
    };
  }

  const resolved = await resolveProjectDoco(params.org, params.project, pathPart);
  if (resolved === null) return null;
  const { proj, doco } = resolved;

  const owned = await db
    .select({ id: versions.id, versionNumber: versions.versionNumber })
    .from(versions)
    .where(and(eq(versions.id, submittedVersionId), eq(versions.docoId, doco.docoId)))
    .limit(1);
  if (owned.length === 0) return null;

  const canonicalPath = pathFromSourcePath(
    doco.pathInSource ?? rebuildPathInSource(pathPart, proj.subpath),
    proj.subpath,
  );
  const encodedPath = encodeDocoUrlPath(`${canonicalPath}@${String(owned[0].versionNumber)}`);

  return {
    docoId: doco.docoId,
    versionId: owned[0].id,
    targetUrl: `/${proj.orgSlug}/${proj.projectSlug}/${encodedPath}`,
  };
}

export const actions = {
  report: async ({ request, params, locals }) => {
    if (!locals.dbUser) return fail(401, { action: "report", error: "generic" });
    const form = await request.formData();
    const targetId = fieldStr(form, "targetId");
    const reason = fieldStr(form, "reason");
    // Moderator context, not authored content; truncating beats erroring.
    const details = fieldStr(form, "details").trim().slice(0, LIMITS.moderationDetails);
    if (fieldStr(form, "targetType") !== "version" || targetId.length === 0) {
      return fail(400, { action: "report", error: "generic" });
    }

    const resolved = await resolveDocoActionVersion(params, targetId);
    if (resolved === null) {
      return fail(404, { action: "report", error: "not_found" });
    }

    const res = await submitReport({
      targetType: "version",
      targetId: resolved.versionId,
      scope: { kind: "version", docoId: resolved.docoId, versionId: resolved.versionId },
      reportedByUserId: locals.dbUser.id,
      reason,
      details,
      targetUrl: resolved.targetUrl,
    });
    if (!res.ok) {
      return fail(res.reason === "invalid_reason" ? 400 : 404, {
        action: "report",
        error: res.reason,
      });
    }
    return { action: "report", ok: true };
  },

  requestDeletion: async ({ request, params, locals }) => {
    if (!locals.dbUser) return fail(401, { action: "requestDeletion", error: "generic" });
    const form = await request.formData();
    const targetId = fieldStr(form, "targetId");
    const reason = fieldStr(form, "reason");
    // Moderator context, not authored content; truncating beats erroring.
    const details = fieldStr(form, "details").trim().slice(0, LIMITS.moderationDetails);
    if (
      fieldStr(form, "targetType") !== "version" ||
      targetId.length === 0 ||
      reason.length === 0
    ) {
      return fail(400, { action: "requestDeletion", error: "generic" });
    }

    const resolved = await resolveDocoActionVersion(params, targetId);
    if (resolved === null) {
      return fail(404, { action: "requestDeletion", error: "not_found" });
    }

    const res = await fileDeletionRequest({
      targetType: "version",
      targetId: resolved.versionId,
      scope: { kind: "version", docoId: resolved.docoId, versionId: resolved.versionId },
      reason,
      details,
      user: { id: locals.dbUser.id, isPlatformAdmin: locals.dbUser.isPlatformAdmin },
      targetUrl: resolved.targetUrl,
    });
    if (!res.ok) {
      return fail(res.reason === "forbidden" ? 403 : res.reason === "invalid_reason" ? 400 : 404, {
        action: "requestDeletion",
        error: res.reason,
      });
    }
    return { action: "requestDeletion", ok: true };
  },

  stamp: async ({ request, params, locals, getClientAddress }) => {
    const form = await request.formData();
    const versionId = fieldStr(form, "versionId");
    const outcome = fieldStr(form, "outcome");
    if (!isStampOutcome(outcome) || versionId.length === 0) {
      return fail(400, { action: "stamp", error: "generic" });
    }

    // Don't trust the client to point the stamp at an arbitrary version: confirm
    // it belongs to the doco (and pinned @ref, if any) in the URL.
    const resolved = await resolveDocoActionVersion(params, versionId);
    if (resolved === null) {
      return fail(404, { action: "stamp", error: "generic" });
    }

    const voter = locals.dbUser ?? null;
    const recorded = await recordStamp({
      versionId: resolved.versionId,
      outcome,
      source: voter ? "human" : "anonymous",
      voterUserId: voter ? voter.id : null,
      // Keyed coarse network bucket: lets scoring discount correlated
      // anonymous bursts from one network without ever storing an address.
      networkBucket: await stampNetworkBucket(getClientAddress()),
    });
    if (recorded === null) return fail(400, { action: "stamp", error: "generic" });

    // The write stays a single insert. The score recompute is debounced off the
    // write path by /api/cron/recompute-scores, which coalesces a burst of stamps
    // on the same version into one recompute. The stamp id goes back to the
    // client so a reader can take it back later (stored locally, never in the
    // cached HTML).
    return { action: "stamp", ok: true, stampId: recorded.stampId };
  },

  // Take back a prior stamp (the "verify" buttons act as a toggle). Append-only:
  // this records a retraction event, it never deletes the ledger row.
  retract: async ({ request, params, locals }) => {
    const form = await request.formData();
    const versionId = fieldStr(form, "versionId");
    const stampId = fieldStr(form, "stampId");
    if (versionId.length === 0 || stampId.length === 0) {
      return fail(400, { action: "retract", error: "generic" });
    }

    // Same doco-and-version binding guard as `stamp`.
    const resolved = await resolveDocoActionVersion(params, versionId);
    if (resolved === null) {
      return fail(404, { action: "retract", error: "generic" });
    }
    if (!isUuid(stampId)) {
      return fail(400, { action: "retract", error: "generic" });
    }

    const result = await retractStamp({
      versionId: resolved.versionId,
      stampId,
      voterUserId: locals.dbUser?.id ?? null,
    });
    if (!result.ok) return fail(400, { action: "retract", error: "generic" });
    return { action: "retract", ok: true };
  },
} satisfies Actions;
