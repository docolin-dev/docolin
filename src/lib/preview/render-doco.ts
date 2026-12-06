import { convertBody } from "$lib/sync/body-pipeline";
import {
  resolveLink,
  resolveSitemapLinks,
  splitFragment,
  type LinkResolveContext,
} from "$lib/doco/resolve-link";
import { isRelativePath, resolveRelativePath } from "$lib/sync/path-resolve";
import { parseTimeEstimate } from "$lib/sync/time-estimate";
import {
  PROJECT_INDEX_PATH,
  docoPublicPath,
  isProjectIndexPath,
  pathFromSourcePath,
} from "$lib/doco-urls";
import { renderMarkdownPreview } from "$lib/markdown-shared";
import { extractToc, extractReadingMinutes } from "$lib/markdown/render";
import type { DocoFrontmatter } from "$lib/sync/frontmatter-schema";
import type { DocoViewData, ResolvedAuthor, ResolvedNavLink } from "$lib/doco/viewer-data";
import type { ImportedDoco, ImportedProject } from "./import-project";
import type { LocalFileSource } from "./local-source";

// Renders one imported doco into the same DocoViewData the live viewer's server
// load produces, so the shared DocoView renders a preview identically to a
// published page, just sourced from local files. Body canonicalization (local
// images to blob: URLs, links through the preview link model) and rendering run
// here, lazily per view. 100% client-side.

// A non-fatal issue found while rendering a preview doco: the doco still
// renders, but the problems console lists it. `detail` is the offending url.
export interface PreviewWarning {
  kind: "missing-image" | "broken-link";
  detail: string;
}

export interface RenderedPreview {
  data: DocoViewData;
  warnings: PreviewWarning[];
  // Revoke the blob: URLs created for local images when navigating away or
  // re-rendering, so they don't leak.
  revoke(): void;
}

export interface PreviewRenderContext {
  // The preview project id (the `<foldername-nanoid>` in the URL). With
  // org.slug = "preview" and project.slug = id, DocoView's `/{org}/{project}/…`
  // URLs become `/preview/{id}/…`, matching the resolved links and sitemap.
  projectId: string;
  projectName: string;
  source: LocalFileSource;
  project: ImportedProject;
  // Resolves frontmatter authors to display-ready form. Injected so the route
  // can hydrate `{handle}` entries with display names from the public endpoint.
  resolveAuthors: (authors: DocoFrontmatter["authors"]) => Promise<ResolvedAuthor[]>;
}

export async function renderPreviewDoco(
  doco: ImportedDoco,
  ctx: PreviewRenderContext,
): Promise<RenderedPreview> {
  const blobUrls: string[] = [];
  const warnings: PreviewWarning[] = [];
  const websiteBase = `/preview/${ctx.projectId}`;
  const blobBase = `/preview/blob/${ctx.projectId}`;
  const docoPrefix = `${websiteBase}/`;
  // The import's effective docs root (Mintlify auto-detection can differ from
  // the user-typed subpath), and whether the Mintlify link model applies.
  const subpath = ctx.project.effectiveSubpath;
  const mintlify = ctx.project.mintlify !== null;

  const linkCtxFor = (docoPath: string): LinkResolveContext => ({
    docoPath,
    subpath,
    allowMdx: mintlify,
    websiteBase,
    forge: { kind: "preview", blobBase },
  });

  // Canonicalize: local images become blob: URLs (a missing one is flagged),
  // links go through the preview link model (a relative link to a doco not in
  // the folder is flagged). Then render with the same pipeline as published.
  const converted = await convertBody(doco.body, {
    rewriteImageUrl: async (url) => {
      const t = url.trim();
      if (
        t.length === 0 ||
        t.startsWith("http://") ||
        t.startsWith("https://") ||
        t.startsWith("data:")
      ) {
        return url;
      }
      // Mintlify authors `/images/x` relative to the docs root, not the repo
      // root (the sync's absoluteBase does the same join).
      const absoluteBase = mintlify && subpath !== null ? `${subpath}/` : "";
      const repoPath = t.startsWith("/")
        ? `${absoluteBase}${t.slice(1)}`
        : resolveRelativePath(doco.pathInSource, t);
      const blob = await ctx.source.readBlob(repoPath);
      if (blob === null) {
        warnings.push({ kind: "missing-image", detail: url });
        return url;
      }
      const blobUrl = URL.createObjectURL(blob);
      blobUrls.push(blobUrl);
      return blobUrl;
    },
    rewriteLink: (url) => {
      const resolved = resolveLink(url, linkCtxFor(doco.pathInSource));
      if (resolved === websiteBase || resolved.startsWith(`${websiteBase}#`)) {
        if (!ctx.project.docos.has(PROJECT_INDEX_PATH)) {
          warnings.push({ kind: "broken-link", detail: url });
        }
      } else if (resolved.startsWith(docoPrefix)) {
        const key = resolved.slice(docoPrefix.length).split("#")[0];
        if (!ctx.project.docos.has(key)) warnings.push({ kind: "broken-link", detail: url });
      }
      return resolved;
    },
    // Mintlify links are root-absolute to the docs root (`/devtools/mcp`); map
    // them into the preview's URL space, like the sync maps them into the
    // project's. docolin repos leave `/` links alone.
    rewriteAbsoluteLink: mintlify
      ? (url) => {
          const { path, fragment } = splitFragment(url);
          const stripped = pathFromSourcePath(path.startsWith("/") ? path.slice(1) : path, null);
          const isRootIndex = stripped.length === 0 || isProjectIndexPath(stripped);
          const targetKey = isRootIndex ? PROJECT_INDEX_PATH : stripped;
          if (!ctx.project.docos.has(targetKey)) {
            warnings.push({ kind: "broken-link", detail: url });
          }
          const target = isRootIndex ? websiteBase : `${websiteBase}/${stripped}`;
          return `${target}${fragment}`;
        }
      : undefined,
  });
  const bodyHtml = await renderMarkdownPreview(converted, {
    language: doco.frontmatter.docolin.language,
  });

  const sitemap =
    doco.sitemap === null || doco.sitemapBasePath === null
      ? null
      : resolveSitemapLinks(doco.sitemap, linkCtxFor(doco.sitemapBasePath));

  const fm = doco.frontmatter;
  const d = fm.docolin;
  const linkCtx = linkCtxFor(doco.pathInSource);
  const time = d.time_estimate !== undefined ? parseTimeEstimate(d.time_estimate) : null;
  const authors = await ctx.resolveAuthors(fm.authors);

  const data: DocoViewData = {
    playground: false,
    // org="preview", project=id so DocoView's internal URLs resolve to /preview/{id}/…
    org: { slug: "preview", displayName: ctx.projectName },
    project: { slug: ctx.projectId, displayName: ctx.projectName },
    gitSource: { repoUrl: "", defaultBranch: "" },
    pathInSource: doco.pathInSource,
    doco: {
      id: doco.pathFromProjectRoot,
      versionId: doco.pathFromProjectRoot,
      title: fm.title,
      description: fm.description ?? null,
      kind: d.kind,
      type: d.type,
      status: d.status,
      difficulty: d.difficulty ?? null,
      timeEstimateMinMinutes: time === null ? null : time.minMinutes,
      timeEstimateMaxMinutes: time === null ? null : time.maxMinutes,
      language: d.language,
      appliesTo: d.applies_to,
      deletedAt: null,
      bodyText: converted,
      bodyHtml,
      toc: extractToc(converted),
      readingMinutes: extractReadingMinutes(converted),
      prevNav: resolveNav(d.prev, doco, ctx, linkCtx),
      nextNav: resolveNav(d.next, doco, ctx, linkCtx),
      sitemap,
      authors,
      verifiedCount: 0,
      pangoScore: null,
      lastConfirmedAt: null,
      versionNumber: 1,
      commitSha: null,
      versionTag: null,
      pathFromProjectRoot: doco.pathFromProjectRoot,
      publishedAt: new Date().toISOString(),
      versions: [],
    },
  };

  return {
    data,
    warnings,
    revoke: () => {
      for (const u of blobUrls) URL.revokeObjectURL(u);
    },
  };
}

// Resolves a prev/next link against the in-memory index (the local equivalent of
// the server's DB lookup): an existing local doco becomes a rich card; anything
// else goes through the shared link model (forge file / external / soft kind).
function resolveNav(
  raw: string | undefined,
  doco: ImportedDoco,
  ctx: PreviewRenderContext,
  linkCtx: LinkResolveContext,
): ResolvedNavLink | null {
  if (raw === undefined) return null;

  const { path, fragment } = splitFragment(raw);
  const previewBase = `/preview/${ctx.projectId}`;
  let targetKey: string | null = null;
  if (isRelativePath(path)) {
    targetKey = pathFromSourcePath(
      resolveRelativePath(doco.pathInSource, path),
      ctx.project.effectiveSubpath,
    );
  } else if (path === previewBase) {
    targetKey = PROJECT_INDEX_PATH;
  } else if (path.startsWith(`${previewBase}/`)) {
    const rest = path.slice(`${previewBase}/`.length);
    targetKey = rest.length === 0 ? PROJECT_INDEX_PATH : rest;
  } else if (ctx.project.mintlify !== null && path.startsWith("/")) {
    // Mintlify habit: prev/next written docs-root-absolute ("/devtools/mcp").
    // That's already the path-from-project-root, so it resolves like the
    // body's absolute links do. Plain docolin repos keep the raw fallback
    // (a site-absolute link there points at docolin itself, not this project).
    const stripped = pathFromSourcePath(path.slice(1), null);
    targetKey = stripped.length === 0 ? PROJECT_INDEX_PATH : stripped;
  }

  if (targetKey !== null) {
    const target = ctx.project.docos.get(targetKey);
    if (target !== undefined) {
      return {
        kind: "resolved",
        title: target.frontmatter.title,
        kindPath: target.frontmatter.docolin.kind,
        href: `${docoPublicPath("preview", ctx.projectId, target.pathFromProjectRoot)}${fragment}`,
      };
    }
  }
  return { kind: "raw", href: resolveLink(raw, linkCtx) };
}
