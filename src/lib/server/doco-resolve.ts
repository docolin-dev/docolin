import { and, asc, desc, eq, exists, inArray, isNotNull, like, sql, type SQL } from "drizzle-orm";
import { db } from "$lib/server/db";
import { docos as docosTable, gitSources, orgs, projects, versions } from "$lib/server/db/schema";
import { fromLtree } from "$lib/server/db/schema/types";
import { isCanonicalLocalizedPathname, stripDocExtension, type VersionRef } from "$lib/doco-urls";

// Shared (org, project) and doco-identity resolution. The public doco viewer
// and the discussions routes both need to turn an `/{org}/{project}/{path}`
// URL into a project + doco row, so the lookups live here once instead of
// being duplicated per route.

// A git-backed project resolved from its (org-slug, project-slug) URL pair.
// Native projects (no git_source row) don't resolve here; callers treat a
// null result as a 404 until native rendering ships.
export interface ResolvedProject {
  orgSlug: string;
  orgDisplayName: string | null;
  ownerOrgId: string;
  // Org admin, denormalized here so discussion moderation can decide
  // canModerate without a second query (admin OR platform-admin).
  ownerOrgAdminUserId: string;
  projectId: string;
  projectSlug: string;
  projectDisplayName: string | null;
  gitSourceId: string;
  subpath: string | null;
  repoUrl: string;
  defaultBranch: string;
}

export async function resolveProjectBySlug(
  orgSlug: string,
  projectSlug: string,
): Promise<ResolvedProject | null> {
  const rows = await db
    .select({
      orgSlug: orgs.slug,
      orgDisplayName: orgs.displayName,
      ownerOrgId: orgs.id,
      ownerOrgAdminUserId: orgs.adminUserId,
      projectId: projects.id,
      projectSlug: projects.slug,
      projectDisplayName: projects.displayName,
      gitSourceId: gitSources.id,
      subpath: gitSources.subpath,
      repoUrl: gitSources.repoUrl,
      defaultBranch: gitSources.defaultBranch,
    })
    .from(projects)
    .innerJoin(orgs, eq(orgs.id, projects.ownerOrgId))
    .innerJoin(gitSources, eq(gitSources.projectId, projects.id))
    .where(and(eq(orgs.slug, orgSlug), eq(projects.slug, projectSlug)))
    .limit(1);
  return rows[0] ?? null;
}

// Stable doco identity row, looked up by its file path inside the git source.
export interface ResolvedDocoIdentity {
  docoId: string;
  pathInSource: string | null;
  deletedAt: Date | null;
  latestPublishedVersionId: string | null;
}

/** Deterministic identity precedence when both `.md` and `.mdx` rows exist for
 *  the same URL stem (e.g. a Mintlify repo or a `.md` -> `.mdx` rename that
 *  left a tombstoned row): live rows always beat soft-deleted siblings, then
 *  lexicographical path (`.md` before `.mdx`), then id. */
const docoIdentityOrderBy = [
  sql`${docosTable.deletedAt} IS NOT NULL ASC`,
  asc(docosTable.pathInSource),
  asc(docosTable.id),
];

/** Pure JS mirror of the SQL subpath prefix rule below, exported for tests
 *  that pin exact parity with rebuildPathInSource() + resolveDocoIdentity(). */
export function subpathPrefixForPathMatch(subpath: string | null): string {
  if (subpath === null || subpath.length === 0 || subpath === "/") return "";
  return subpath.endsWith("/") ? subpath : `${subpath}/`;
}

/** SQL predicate matching `docos.path_in_source` to a URL path (`.md` or `.mdx`)
 *  using the joined `git_sources.subpath` column, so project + doco + version
 *  can resolve in one round trip instead of three. Includes the explicit
 *  `IS NOT NULL` predicate so PostgreSQL can match the partial unique index
 *  `docos_git_source_path_unique`. */
export function docoPathMatchSql(urlPath: string): SQL {
  const prefix = sql`CASE
    WHEN ${gitSources.subpath} IS NULL OR ${gitSources.subpath} = '' OR ${gitSources.subpath} = '/' THEN ''
    WHEN right(${gitSources.subpath}, 1) = '/' THEN ${gitSources.subpath}
    ELSE ${gitSources.subpath} || '/'
  END`;
  return sql`${isNotNull(docosTable.pathInSource)} AND ${docosTable.pathInSource} IN ((${prefix}) || ${`${urlPath}.md`}, (${prefix}) || ${`${urlPath}.mdx`})`;
}

/** Resolves a git-backed project AND one doco identity row in a single query. */
export async function resolveProjectDoco(
  orgSlug: string,
  projectSlug: string,
  urlPath: string,
): Promise<{ proj: ResolvedProject; doco: ResolvedDocoIdentity } | null> {
  const rows = await db
    .select({
      orgSlug: orgs.slug,
      orgDisplayName: orgs.displayName,
      ownerOrgId: orgs.id,
      ownerOrgAdminUserId: orgs.adminUserId,
      projectId: projects.id,
      projectSlug: projects.slug,
      projectDisplayName: projects.displayName,
      gitSourceId: gitSources.id,
      subpath: gitSources.subpath,
      repoUrl: gitSources.repoUrl,
      defaultBranch: gitSources.defaultBranch,
      docoId: docosTable.id,
      pathInSource: docosTable.pathInSource,
      deletedAt: docosTable.deletedAt,
      latestPublishedVersionId: docosTable.latestPublishedVersionId,
    })
    .from(projects)
    .innerJoin(orgs, eq(orgs.id, projects.ownerOrgId))
    .innerJoin(gitSources, eq(gitSources.projectId, projects.id))
    .innerJoin(
      docosTable,
      and(eq(docosTable.gitSourceId, gitSources.id), docoPathMatchSql(urlPath)),
    )
    .where(and(eq(orgs.slug, orgSlug), eq(projects.slug, projectSlug)))
    .orderBy(...docoIdentityOrderBy)
    .limit(1);
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    proj: {
      orgSlug: row.orgSlug,
      orgDisplayName: row.orgDisplayName,
      ownerOrgId: row.ownerOrgId,
      ownerOrgAdminUserId: row.ownerOrgAdminUserId,
      projectId: row.projectId,
      projectSlug: row.projectSlug,
      projectDisplayName: row.projectDisplayName,
      gitSourceId: row.gitSourceId,
      subpath: row.subpath,
      repoUrl: row.repoUrl,
      defaultBranch: row.defaultBranch,
    },
    doco: {
      docoId: row.docoId,
      pathInSource: row.pathInSource,
      deletedAt: row.deletedAt,
      latestPublishedVersionId: row.latestPublishedVersionId,
    },
  };
}

/** Max signed 32-bit integer accepted by PostgreSQL `integer` columns. */
const MAX_PG_INT4 = 2_147_483_647;

export const DOCO_CACHE_IMMUTABLE = "public, max-age=31536000, immutable";
export const DOCO_CACHE_REVALIDATE =
  "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800";
export const DOCO_CACHE_VERSIONED_DATA =
  "public, max-age=0, s-maxage=300, stale-while-revalidate=3600";
export const DOCO_CACHE_DATA_REQUEST = "private, no-store";
export const CANONICAL_DATA_SEARCH = "?x-sveltekit-invalidated=01";

/** True when a version ref uniquely pins a single immutable revision (a full
 *  40-char commit SHA owned by exactly one doco row). Shared by the HTML viewer
 *  and raw markdown endpoint so both apply 1-year immutable caching under the
 *  exact same invariant. */
export function isImmutableDocoVersion(
  versionRef: VersionRef | null,
  matchingDocoCount: number,
): boolean {
  return (
    matchingDocoCount === 1 &&
    versionRef !== null &&
    versionRef.kind === "sha" &&
    versionRef.value.length === 40
  );
}

export interface DocoViewerCacheCanonical {
  /** Incoming localized page pathname (`event.url.pathname`), before Paraglide strips `/en`. */
  pagePathname: string;
  /** Raw query string from the incoming page URL (`rawUrlSearch(event.url)`). */
  pageSearch: string;
  /** De-localized canonical page pathnames purged by `publicLatestUrls`. */
  expectedLatestPagePathnames: readonly string[];
}

function matchesExpectedDataPathname(
  requestPathname: string | undefined,
  expected: string | readonly string[] | undefined,
): boolean {
  if (expected === undefined) return true;
  if (typeof expected === "string") return requestPathname === expected;
  return requestPathname !== undefined && expected.includes(requestPathname);
}

/** Cache-Control policy for the public doco viewer. Full 40-char commit SHA
 *  HTML responses matching a single doco row are immutable. Latest HTML and
 *  SvelteKit `__data.json` requests are edge-cached with `max-age=0` (never
 *  `immutable`) only when the incoming localized pathname, raw query string,
 *  and data suffix match what `publicLatestUrls` purges; non-canonical query
 *  strings, explicit base-locale `/en/...` prefixes, and trailing-slash data
 *  requests stay `private, no-store`. Explicit versioned data requests (not
 *  purged on sync) use a shorter 5-minute edge TTL. */
export function docoViewerCacheControl(
  versionRef: VersionRef | null,
  isDataRequest: boolean,
  matchingDocoCount: number,
  requestSearch: string = CANONICAL_DATA_SEARCH,
  requestPathname?: string,
  expectedLatestDataPathname?: string | readonly string[],
  canonicalPage?: DocoViewerCacheCanonical,
): string {
  const hasCanonicalLatestPagePathname =
    canonicalPage === undefined ||
    canonicalPage.expectedLatestPagePathnames.some((base) =>
      isCanonicalLocalizedPathname(canonicalPage.pagePathname, base),
    );
  if (isDataRequest) {
    if (requestSearch !== CANONICAL_DATA_SEARCH) return DOCO_CACHE_DATA_REQUEST;
    if (versionRef === null) {
      if (
        !hasCanonicalLatestPagePathname ||
        !matchesExpectedDataPathname(requestPathname, expectedLatestDataPathname)
      ) {
        return DOCO_CACHE_DATA_REQUEST;
      }
      return DOCO_CACHE_REVALIDATE;
    }
    return DOCO_CACHE_VERSIONED_DATA;
  }
  if (isImmutableDocoVersion(versionRef, matchingDocoCount)) {
    return DOCO_CACHE_IMMUTABLE;
  }
  if (versionRef === null && canonicalPage !== undefined) {
    if (!hasCanonicalLatestPagePathname || canonicalPage.pageSearch.length > 0) {
      return DOCO_CACHE_DATA_REQUEST;
    }
  }
  return DOCO_CACHE_REVALIDATE;
}

function versionRefPredicate(versionRef: VersionRef): SQL {
  if (versionRef.kind === "number") return eq(versions.versionNumber, versionRef.value);
  if (versionRef.kind === "sha") return like(versions.commitSha, `${versionRef.value}%`);
  return eq(versions.versionTag, versionRef.value);
}

/** Resolves org + project + git_source + ONE deterministic doco identity + the
 *  requested version in a single SQL round trip. For explicit version refs
 *  (`@1`, `@tag`, `@sha`), candidate docos are narrowed to those owning a
 *  matching version before `LIMIT 1`, so historical links unique to a
 *  lower-ranked `.md`/`.mdx` sibling still resolve while live docos still win
 *  when both siblings have that version. The outer join returns up to 2 rows
 *  to reject ambiguous short SHA prefixes within that doco's history. */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
export async function resolveProjectDocoVersion(
  orgSlug: string,
  projectSlug: string,
  pathPart: string,
  versionRef: VersionRef | null,
) {
  // Reject values outside PostgreSQL `integer` range before binding so
  // junk URLs like `@9999999999999` 404 cleanly instead of throwing 22003.
  if (
    versionRef !== null &&
    versionRef.kind === "number" &&
    (!Number.isSafeInteger(versionRef.value) ||
      versionRef.value < 1 ||
      versionRef.value > MAX_PG_INT4)
  ) {
    return [];
  }

  const matchedDoco = db.$with("matched_doco").as(
    db
      .select({
        orgSlug: sql<string>`${orgs.slug}`.as("org_slug"),
        orgDisplayName: sql<string | null>`${orgs.displayName}`.as("org_display_name"),
        projectSlug: sql<string>`${projects.slug}`.as("project_slug"),
        projectDisplayName: sql<string | null>`${projects.displayName}`.as("project_display_name"),
        gitSourceId: sql<string>`${gitSources.id}`.as("git_source_id"),
        subpath: gitSources.subpath,
        repoUrl: gitSources.repoUrl,
        defaultBranch: gitSources.defaultBranch,
        lastSyncedAt: gitSources.lastSyncedAt,
        syncPausedAt: gitSources.pausedAt,
        projectId: sql<string>`${projects.id}`.as("matched_project_id"),
        docoId: sql<string>`${docosTable.id}`.as("matched_doco_id"),
        pathInSource: docosTable.pathInSource,
        deletedAt: docosTable.deletedAt,
        latestPublishedVersionId: docosTable.latestPublishedVersionId,
        matchingDocoCount: sql<number>`cast(count(*) over () as integer)`.as("matching_doco_count"),
      })
      .from(projects)
      .innerJoin(orgs, eq(orgs.id, projects.ownerOrgId))
      .innerJoin(gitSources, eq(gitSources.projectId, projects.id))
      .innerJoin(
        docosTable,
        and(eq(docosTable.gitSourceId, gitSources.id), docoPathMatchSql(pathPart)),
      )
      .where(
        and(
          eq(orgs.slug, orgSlug),
          eq(projects.slug, projectSlug),
          versionRef === null
            ? undefined
            : exists(
                db
                  .select({ one: sql`1` })
                  .from(versions)
                  .where(and(eq(versions.docoId, docosTable.id), versionRefPredicate(versionRef))),
              ),
        ),
      )
      .orderBy(...docoIdentityOrderBy)
      .limit(1),
  );

  const versionJoinCondition =
    versionRef === null
      ? and(
          eq(versions.docoId, matchedDoco.docoId),
          eq(versions.id, matchedDoco.latestPublishedVersionId),
        )
      : and(eq(versions.docoId, matchedDoco.docoId), versionRefPredicate(versionRef));

  return db
    .with(matchedDoco)
    .select({
      orgSlug: matchedDoco.orgSlug,
      orgDisplayName: matchedDoco.orgDisplayName,
      projectSlug: matchedDoco.projectSlug,
      projectDisplayName: matchedDoco.projectDisplayName,
      gitSourceId: matchedDoco.gitSourceId,
      subpath: matchedDoco.subpath,
      repoUrl: matchedDoco.repoUrl,
      defaultBranch: matchedDoco.defaultBranch,
      lastSyncedAt: matchedDoco.lastSyncedAt,
      syncPausedAt: matchedDoco.syncPausedAt,
      docoId: matchedDoco.docoId,
      pathInSource: matchedDoco.pathInSource,
      deletedAt: matchedDoco.deletedAt,
      matchingDocoCount: matchedDoco.matchingDocoCount,
      versionId: versions.id,
      versionNumber: versions.versionNumber,
      commitSha: versions.commitSha,
      versionTag: versions.versionTag,
      title: versions.title,
      description: versions.description,
      kind: versions.kind,
      type: versions.type,
      status: versions.status,
      difficulty: versions.difficulty,
      timeEstimateMinMinutes: versions.timeEstimateMinMinutes,
      timeEstimateMaxMinutes: versions.timeEstimateMaxMinutes,
      language: versions.language,
      appliesTo: versions.appliesTo,
      aliases: versions.aliases,
      references: versions.references,
      supersededBy: versions.supersededBy,
      bodyText: versions.bodyText,
      frontmatterExtra: versions.frontmatterExtra,
      prevLink: versions.prevLink,
      nextLink: versions.nextLink,
      sitemap: versions.sitemap,
      authors: versions.authors,
      verifiedCount: versions.verificationStampCount,
      pangoScore: versions.verificationScore,
      lastConfirmedAt: versions.verificationLastConfirmedAt,
      publishedAt: versions.publishedAt,
      isLatest: versions.isLatest,
      projectId: matchedDoco.projectId,
    })
    .from(matchedDoco)
    .innerJoin(versions, versionJoinCondition)
    .orderBy(desc(versions.versionNumber))
    .limit(versionRef === null ? 1 : 2);
}

export async function resolveDocoIdentity(
  gitSourceId: string,
  pathInSource: string,
): Promise<ResolvedDocoIdentity | null> {
  // Callers build the path with a `.md` extension (rebuildPathInSource), but the
  // actual file may be `.mdx` (Mintlify import). One URL maps to one file, so
  // matching both candidates is unambiguous.
  const base = stripDocExtension(pathInSource);
  const candidates = base === pathInSource ? [pathInSource] : [`${base}.md`, `${base}.mdx`];
  const rows = await db
    .select({
      docoId: docosTable.id,
      pathInSource: docosTable.pathInSource,
      deletedAt: docosTable.deletedAt,
      latestPublishedVersionId: docosTable.latestPublishedVersionId,
    })
    .from(docosTable)
    .where(
      and(
        eq(docosTable.gitSourceId, gitSourceId),
        isNotNull(docosTable.pathInSource),
        inArray(docosTable.pathInSource, candidates),
      ),
    )
    .orderBy(...docoIdentityOrderBy)
    .limit(1);
  return rows[0] ?? null;
}

// Display header for a doco (title + kind-path segments), read from its latest
// published version. Used by the discussion routes for the page title and the
// navbar breadcrumb. Falls back to empty when no published version exists.
export async function getDocoHeader(
  latestPublishedVersionId: string | null,
): Promise<{ title: string | null; kindSegments: string[] }> {
  if (latestPublishedVersionId === null) return { title: null, kindSegments: [] };
  const rows = await db
    .select({ title: versions.title, kind: versions.kind })
    .from(versions)
    .where(eq(versions.id, latestPublishedVersionId))
    .limit(1);
  if (rows.length === 0) return { title: null, kindSegments: [] };
  return { title: rows[0].title, kindSegments: fromLtree(rows[0].kind).split("/") };
}
