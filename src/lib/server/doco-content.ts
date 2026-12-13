import { desc, eq } from "drizzle-orm";
import { stringify as stringifyYaml } from "yaml";
import { db } from "$lib/server/db";
import { versions } from "$lib/server/db/schema";
import { fromLtree } from "$lib/server/db/schema/types";
import {
  resolveProjectBySlug,
  resolveDocoIdentity,
  resolveProjectDocoVersion,
  isImmutableDocoVersion,
  getDocoHeader,
} from "$lib/server/doco-resolve";
import { resolveAuthors, type ResolvedAuthor } from "$lib/server/authors";
import {
  getThread,
  listThreads,
  getDiscussionEditHistory,
  getReplyEditHistory,
  type ThreadFilter,
  type EditVersion,
} from "$lib/server/discussions";
import { buildDiscussionMarkdown } from "$lib/server/discussion-markdown";
import {
  PROJECT_INDEX_PATH,
  discussionRef,
  docoPublicPath,
  encodeDocoUrlPath,
  isAllDigits,
  parseDiscussionNumber,
  parseVersionRef,
  pathFromSourcePath,
  rebuildPathInSource,
} from "$lib/doco-urls";
import { SITE_URL } from "$lib/site";
import { forgeSourceUrl } from "$lib/git/edit-url";

// Resolves a doco's full content by its public URL parts, returning the canonical
// markdown body plus the metadata needed for attribution. Shared by the raw
// markdown routes and the MCP fetch tool, so both serve the same bytes and the
// same citation. Returns null for a missing project / doco / version.

const SHORT_SHA_LENGTH = 7;

export interface DocoVersionSummary {
  number: number;
  commitSha: string | null;
  publishedAt: Date | string;
  pango: number | null;
  isLatest: boolean;
}

export interface DocoContent {
  orgSlug: string;
  projectSlug: string;
  pathFromProjectRoot: string;
  projectId: string;
  docoId: string;
  versionId: string;
  versionNumber: number;
  commitSha: string | null;
  versionTag: string | null;
  /** True when the request was for the latest version (no @-suffix). */
  isLatestRequest: boolean;
  /** True when the requested ref uniquely pins one immutable 40-char SHA. */
  isImmutableVersion: boolean;
  /** True when the source file was removed from the repo (content still valid). */
  removedFromSource: boolean;
  /** True when the unversioned `/org/project/path` URL resolves to this doco
   *  (live and not shadowed by a live `.md` sibling at the same stem). */
  isCanonicalLatestIdentity: boolean;
  title: string;
  description: string | null;
  /** Display kind path, e.g. `hardware/gpu/nvidia`. */
  kindPath: string;
  type: string;
  status: string;
  language: string;
  appliesTo: string[];
  difficulty: string | null;
  timeEstimateMinMinutes: number | null;
  timeEstimateMaxMinutes: number | null;
  aliases: string[];
  references: string[];
  prevLink: string | null;
  nextLink: string | null;
  supersededBy: string | null;
  bodyText: string;
  /** The doco's original frontmatter, as authored, replayed in the raw output. It is
   *  the parsed fields re-serialized, so not byte-exact YAML (comments / quoting / key
   *  order are not kept); the byte-exact file is the source commit. Empty for versions
   *  synced before capture; the builder then falls back to title/description. */
  frontmatterExtra: Record<string, unknown>;
  /** Forge URL of the source file pinned to this version's commit: the byte-exact
   *  original, so "the original lives upstream" travels with the bytes. */
  sourceFileUrl: string;
  authors: ResolvedAuthor[];
  pangoScore: number | null;
  verifiedCount: number;
  lastConfirmedAt: Date | string | null;
  publishedAt: Date | string;
  /** True when this is the latest published version of its doco. */
  isLatest: boolean;
  /** Full version history, newest first, so a raw reader can find an older fit. */
  versions: DocoVersionSummary[];
  /** Visible discussion counts, so a raw reader knows community fixes exist. */
  discussions: { total: number; answered: number };
}

export async function getDocoContent(
  orgSlug: string,
  projectSlug: string,
  pathWithRef: string,
): Promise<DocoContent | null> {
  const effectivePath = pathWithRef === "" ? PROJECT_INDEX_PATH : pathWithRef;
  const { pathPart, versionRef } = parseVersionRef(effectivePath);

  // Share the viewer's version-aware CTE so historical refs owned only by a
  // soft-deleted `.md`/`.mdx` sibling resolve identically for raw markdown and
  // MCP reads, and out-of-range numeric refs 404 cleanly before hitting Postgres.
  const rows = await resolveProjectDocoVersion(orgSlug, projectSlug, pathPart, versionRef);
  if (rows.length !== 1) return null;
  const v = rows[0];

  const resolvedPathInSource = v.pathInSource ?? rebuildPathInSource(pathPart, v.subpath);
  const pathFromProjectRoot = pathFromSourcePath(resolvedPathInSource, v.subpath);
  // The source file on the forge, pinned to this version's commit (falls back to
  // the default branch on the rare version with no recorded SHA). Mirrors the
  // viewer's "view source" button, so the pointer travels with copy / raw / MCP.
  const sourceFileUrl = forgeSourceUrl(
    v.repoUrl,
    v.commitSha !== null ? { commit: v.commitSha } : { branch: v.defaultBranch },
    resolvedPathInSource,
  );

  // Because `docoIdentityOrderBy` ranks live rows ahead of soft-deleted ones
  // and `.md` ahead of `.mdx`, the only live doco that can be shadowed at the
  // bare `/org/project/path` URL is a live `.mdx` reached via an explicit `@ref`.
  const needsCanonicalCheck =
    versionRef !== null &&
    v.deletedAt === null &&
    resolvedPathInSource.toLowerCase().endsWith(".mdx");

  // Self-describing extras for the raw / MCP markdown: authors, full version
  // history, visible discussion counts, and (only for versioned `.mdx` reads)
  // canonical identity. Parallel, since all depend only on the resolved row.
  const [authors, versionList, threads, canonicalIdentity] = await Promise.all([
    resolveAuthors(v.authors),
    db
      .select({
        number: versions.versionNumber,
        commitSha: versions.commitSha,
        publishedAt: versions.publishedAt,
        pango: versions.verificationScore,
        isLatest: versions.isLatest,
      })
      .from(versions)
      .where(eq(versions.docoId, v.docoId))
      .orderBy(desc(versions.versionNumber)),
    listThreads(v.docoId, "all"),
    needsCanonicalCheck
      ? resolveDocoIdentity(v.gitSourceId, resolvedPathInSource)
      : Promise.resolve(null),
  ]);

  const isCanonicalLatestIdentity =
    v.deletedAt === null &&
    (!needsCanonicalCheck || canonicalIdentity === null || canonicalIdentity.docoId === v.docoId);

  return {
    orgSlug: v.orgSlug,
    projectSlug: v.projectSlug,
    pathFromProjectRoot,
    projectId: v.projectId,
    docoId: v.docoId,
    versionId: v.versionId,
    versionNumber: v.versionNumber,
    commitSha: v.commitSha,
    versionTag: v.versionTag,
    isLatestRequest: versionRef === null,
    isImmutableVersion: isImmutableDocoVersion(versionRef, v.matchingDocoCount),
    removedFromSource: v.deletedAt !== null,
    isCanonicalLatestIdentity,
    title: v.title,
    description: v.description,
    kindPath: fromLtree(v.kind),
    type: v.type,
    status: v.status,
    language: v.language,
    appliesTo: v.appliesTo,
    difficulty: v.difficulty,
    timeEstimateMinMinutes: v.timeEstimateMinMinutes,
    timeEstimateMaxMinutes: v.timeEstimateMaxMinutes,
    aliases: v.aliases,
    references: v.references,
    prevLink: v.prevLink,
    nextLink: v.nextLink,
    supersededBy: v.supersededBy,
    bodyText: v.bodyText,
    frontmatterExtra: v.frontmatterExtra,
    sourceFileUrl,
    authors,
    pangoScore: v.pangoScore,
    verifiedCount: v.verifiedCount,
    lastConfirmedAt: v.lastConfirmedAt,
    publishedAt: v.publishedAt,
    isLatest: v.isLatest,
    versions: versionList,
    discussions: {
      total: threads.length,
      answered: threads.filter((t) => t.isAnswered).length,
    },
  };
}

/** Short, immutable ref for a non-latest version's URL (prefer the SHA).
 *  Extends past the first a-f hex character whenever the 7-char prefix is all
 *  digits so `parseVersionRef` never misparses it as a numeric versionNumber. */
export function versionSuffix(content: Pick<DocoContent, "commitSha" | "versionNumber">): string {
  if (content.commitSha !== null && content.commitSha.length >= 4) {
    const sha = content.commitSha;
    let end = Math.min(SHORT_SHA_LENGTH, sha.length);
    while (end < sha.length && isAllDigits(sha.slice(0, end))) {
      end += 1;
    }
    const prefix = sha.slice(0, end);
    if (!isAllDigits(prefix)) return prefix;
  }
  return String(content.versionNumber);
}

/** Canonical doco URL path (with @-suffix only when a specific version was asked). */
export function docoUrlPath(content: DocoContent): string {
  if (content.isLatestRequest) {
    return docoPublicPath(content.orgSlug, content.projectSlug, content.pathFromProjectRoot);
  }
  return `/${content.orgSlug}/${content.projectSlug}/${content.pathFromProjectRoot}@${versionSuffix(content)}`;
}

// Authored-frontmatter author entry, reconstructed from the resolved author:
// docolin users keep their handle, external authors their name/url. Mirrors the
// frontmatter `authors` shape so the raw doco round-trips toward its source. A
// tombstoned account is emitted as a deleted marker, never its retired handle.
function frontmatterAuthor(a: ResolvedAuthor): Record<string, unknown> {
  if (a.kind === "user") return a.deleted ? { deleted: true } : { handle: a.handle };
  const out: Record<string, unknown> = { name: a.name };
  if (a.username !== null) out.username = a.username;
  if (a.url !== null) out.url = a.url;
  return out;
}

// Reconstructs the time_estimate string ("5m", "1h", "1h30m", or a "min-max"
// range) from the stored minute bounds.
function formatDuration(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours === 0) return `${String(mins)}m`;
  if (mins === 0) return `${String(hours)}h`;
  return `${String(hours)}h${String(mins)}m`;
}

// Date-only (YYYY-MM-DD) rendering for the live block; the driver hands back a
// Date or an ISO string depending on the path, so handle both.
function isoDate(value: Date | string): string {
  return (value instanceof Date ? value.toISOString() : value).slice(0, 10);
}

// Reconstructs the doco's frontmatter in two clearly-separated layers: the
// author's original frontmatter, as authored, replayed at the top level (title,
// description, their `docolin:` classification block, any custom keys), then a
// single `docolin_generated` key holding only what docolin computes, the
// upstream source pointer, the canonical url, live verification, version
// history, and discussion pointer, so a reader can tell exactly what the author
// wrote apart from what docolin added. The classification (kind, type, ...) is
// authored content and lives in the author's own `docolin:` block, never in
// `docolin_generated`. `authors` is overridden with the resolved
// (deleted-account-safe) list. URLs use baseUrl (the serving origin) so dev
// links resolve and production links are canonical. A re-ingest reads the
// author's fields and ignores `docolin_generated`.
function buildFrontmatter(content: DocoContent, baseUrl: string): Record<string, unknown> {
  const generated: Record<string, unknown> = {};

  // The upstream original, pinned to this version's commit: commit first, then url.
  const source: Record<string, unknown> = {};
  if (content.commitSha !== null) source.commit = content.commitSha;
  source.url = content.sourceFileUrl;
  generated.source = source;

  const explicitBase = `/${content.orgSlug}/${content.projectSlug}/${content.pathFromProjectRoot}`;
  const canonicalLatest = docoPublicPath(
    content.orgSlug,
    content.projectSlug,
    content.pathFromProjectRoot,
  );
  generated.url = `${baseUrl}${docoUrlPath(content)}`;
  const verification: Record<string, unknown> = {
    pango: content.pangoScore,
    stamps: content.verifiedCount,
  };
  if (content.lastConfirmedAt !== null) {
    verification.last_confirmed = isoDate(content.lastConfirmedAt);
  }
  generated.verification = verification;
  generated.version = {
    number: content.versionNumber,
    published_at: isoDate(content.publishedAt),
    is_latest: content.isLatest,
  };
  generated.versions = content.versions.map((ver) => ({
    number: ver.number,
    published_at: isoDate(ver.publishedAt),
    pango: ver.pango,
    // A tombstoned sibling or a live `.mdx` shadowed by a live `.md` still has
    // isLatest = true on its own latest version, while the unversioned URL
    // resolves to the higher-ranked sibling at the same stem. Keep non-canonical
    // doco history links pinned with @ref so they stay on this doco.
    url:
      ver.isLatest && content.isCanonicalLatestIdentity
        ? `${baseUrl}${canonicalLatest}`
        : `${baseUrl}${explicitBase}@${versionSuffix({ commitSha: ver.commitSha, versionNumber: ver.number })}`,
  }));
  generated.discussions = {
    total: content.discussions.total,
    answered: content.discussions.answered,
    url: `${baseUrl}${explicitBase}/discussions`,
  };

  // Replay the author's original frontmatter as authored (parsed fields, not byte-
  // exact YAML; the byte-exact file is the source commit). A version synced before
  // capture has an empty object, so reconstruct the authored layer, title,
  // description, and the `docolin:` classification block, from the resolved
  // fields. Override `authors` with the resolved list (a retired handle never
  // leaks) and always overwrite `docolin_generated` so an author-written key of
  // that name can't spoof docolin's block.
  const original: Record<string, unknown> = { ...content.frontmatterExtra };
  if (Object.keys(original).length === 0) {
    original.title = content.title;
    if (content.description !== null) original.description = content.description;
    original.docolin = reconstructedDocolinBlock(content);
  }
  original.authors = content.authors.map(frontmatterAuthor);
  original.docolin_generated = generated;
  return original;
}

// The author's `docolin:` classification block rebuilt from the resolved fields,
// for versions synced before frontmatter capture (their original YAML was not
// stored). Values are the resolved forms, so e.g. prev/next are links rather
// than the author's relative paths; close enough for a re-ingestable fallback.
function reconstructedDocolinBlock(content: DocoContent): Record<string, unknown> {
  const block: Record<string, unknown> = {
    schema_version: 1,
    kind: content.kindPath,
    type: content.type,
  };
  if (content.appliesTo.length > 0) block.applies_to = content.appliesTo;
  block.language = content.language;
  if (content.difficulty !== null) block.difficulty = content.difficulty;
  if (content.timeEstimateMinMinutes !== null) {
    const min = content.timeEstimateMinMinutes;
    const max = content.timeEstimateMaxMinutes ?? min;
    block.time_estimate =
      min === max ? formatDuration(min) : `${formatDuration(min)}-${formatDuration(max)}`;
  }
  block.status = content.status;
  if (content.supersededBy !== null) block.superseded_by = content.supersededBy;
  if (content.aliases.length > 0) block.aliases = content.aliases;
  if (content.references.length > 0) block.references = content.references;
  if (content.prevLink !== null) block.prev = content.prevLink;
  if (content.nextLink !== null) block.next = content.nextLink;
  return block;
}

/**
 * Renders a doco as standalone markdown: the reconstructed YAML frontmatter
 * (authored fields + docolin's signals under `docolin:`) followed by the body.
 * Self-contained, so wherever it's pasted or fetched the metadata and citation
 * travel with it.
 */
export function buildDocoMarkdown(content: DocoContent, baseUrl: string): string {
  const frontmatter = stringifyYaml(buildFrontmatter(content, baseUrl)).trimEnd();
  return `---\n${frontmatter}\n---\n\n${content.bodyText}\n`;
}

// ── Discussions ─────────────────────────────────────────────────────────────

export interface DiscussionMarkdownOptions {
  /** Include each post's prior edited versions inline (default true). */
  includeEdits?: boolean;
}

export interface DiscussionMarkdownResult {
  markdown: string;
  canonicalRef: string;
  canonicalPathname: string;
}

/** Resolves a discussion by its public URL parts to standalone markdown plus
 *  its canonical `{number}-{slug}` ref and `/raw/...` pathname, or null. */
export async function getDiscussionMarkdownWithMeta(
  orgSlug: string,
  projectSlug: string,
  docoPath: string,
  ref: string,
  options: DiscussionMarkdownOptions = {},
): Promise<DiscussionMarkdownResult | null> {
  const proj = await resolveProjectBySlug(orgSlug, projectSlug);
  if (proj === null) return null;
  const number = parseDiscussionNumber(ref);
  if (number === null) return null;

  const expectedPathInSource = rebuildPathInSource(docoPath, proj.subpath);
  const docoIdRow = await resolveDocoIdentity(proj.gitSourceId, expectedPathInSource);
  if (docoIdRow === null) return null;

  const thread = await getThread(docoIdRow.docoId, number);
  if (thread === null) return null;

  const pathFromProjectRoot = pathFromSourcePath(
    docoIdRow.pathInSource ?? expectedPathInSource,
    proj.subpath,
  );
  const guidePath = `/${proj.orgSlug}/${proj.projectSlug}/${pathFromProjectRoot}`;
  const canonicalRef = discussionRef(thread.number, thread.title);
  const canonicalPathname = `/raw/${proj.orgSlug}/${proj.projectSlug}/${encodeDocoUrlPath(pathFromProjectRoot)}/discussions/${encodeURIComponent(canonicalRef)}`;
  const url = `${SITE_URL}${guidePath}/discussions/${canonicalRef}`;

  // Prior edited versions, fetched in parallel for the posts that were edited.
  const includeEdits = options.includeEdits ?? true;
  const editedReplies = includeEdits
    ? thread.replies.filter((reply) => reply.isEdited && !reply.removed)
    : [];
  const [opHistory, replyHistories] = await Promise.all([
    includeEdits && thread.op.isEdited
      ? getDiscussionEditHistory(thread.id)
      : Promise.resolve<EditVersion[] | null>([]),
    Promise.all(editedReplies.map((reply) => getReplyEditHistory(reply.id))),
  ]);
  const replyEdits = new Map<string, EditVersion[]>();
  editedReplies.forEach((reply, i) => replyEdits.set(reply.id, replyHistories[i] ?? []));

  const markdown = buildDiscussionMarkdown({
    thread,
    url,
    docoPath: guidePath,
    opEdits: opHistory ?? [],
    replyEdits,
  });
  return { markdown, canonicalRef, canonicalPathname };
}

/** Resolves a discussion by its public URL parts to standalone markdown, or null. */
export async function getDiscussionMarkdown(
  orgSlug: string,
  projectSlug: string,
  docoPath: string,
  ref: string,
  options: DiscussionMarkdownOptions = {},
): Promise<string | null> {
  const res = await getDiscussionMarkdownWithMeta(orgSlug, projectSlug, docoPath, ref, options);
  return res?.markdown ?? null;
}

export interface DiscussionListMarkdownResult {
  markdown: string;
  canonicalPathname: string;
}

/** Resolves a doco's discussion list to a standalone markdown index plus its
 *  canonical `/raw/.../discussions` pathname, or null. */
export async function getDiscussionListMarkdownWithMeta(
  orgSlug: string,
  projectSlug: string,
  docoPath: string,
  filter: ThreadFilter = "all",
): Promise<DiscussionListMarkdownResult | null> {
  const proj = await resolveProjectBySlug(orgSlug, projectSlug);
  if (proj === null) return null;
  const expectedPathInSource = rebuildPathInSource(docoPath, proj.subpath);
  const docoIdRow = await resolveDocoIdentity(proj.gitSourceId, expectedPathInSource);
  if (docoIdRow === null) return null;

  const [threads, header] = await Promise.all([
    listThreads(docoIdRow.docoId, filter),
    getDocoHeader(docoIdRow.latestPublishedVersionId),
  ]);
  const pathFromProjectRoot = pathFromSourcePath(
    docoIdRow.pathInSource ?? expectedPathInSource,
    proj.subpath,
  );
  const guidePath = `/${proj.orgSlug}/${proj.projectSlug}/${pathFromProjectRoot}`;
  const canonicalPathname = `/raw/${proj.orgSlug}/${proj.projectSlug}/${encodeDocoUrlPath(pathFromProjectRoot)}/discussions`;
  const guideTitle = header.title ?? pathFromProjectRoot;

  const frontmatter = stringifyYaml({
    doco: guidePath,
    source: `${SITE_URL}${guidePath}/discussions`,
    count: threads.length,
  }).trimEnd();

  const lines = threads.map((t) => {
    const url = `${SITE_URL}${guidePath}/discussions/${discussionRef(t.number, t.title)}`;
    const tags = [
      t.status,
      t.isAnswered ? "answered" : "",
      t.isPinned ? "pinned" : "",
      `${String(t.replyCount)} ${t.replyCount === 1 ? "reply" : "replies"}`,
      t.authorDeleted ? "deleted account" : (t.authorDisplayName ?? `@${t.authorHandle}`),
    ].filter((tag) => tag.length > 0);
    return `- [#${String(t.number)} ${t.title}](${url}) · ${tags.join(" · ")}`;
  });
  const body = lines.length > 0 ? lines.join("\n") : "_No discussions yet._";

  return {
    markdown: `---\n${frontmatter}\n---\n\n# Discussions: ${guideTitle}\n\n${body}\n`,
    canonicalPathname,
  };
}

/** Resolves a doco's discussion list to a standalone markdown index, or null. */
export async function getDiscussionListMarkdown(
  orgSlug: string,
  projectSlug: string,
  docoPath: string,
  filter: ThreadFilter = "all",
): Promise<string | null> {
  const res = await getDiscussionListMarkdownWithMeta(orgSlug, projectSlug, docoPath, filter);
  return res?.markdown ?? null;
}
