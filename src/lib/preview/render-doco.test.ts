import { describe, it, expect } from "bun:test";
import { renderPreviewDoco } from "./render-doco";
import type { ImportedDoco, ImportedProject } from "./import-project";
import type { LocalFileSource } from "./local-source";

function makeDoco(args: {
  pathInSource: string;
  pathFromProjectRoot: string;
  title: string;
  body: string;
  prev?: string;
}): ImportedDoco {
  return {
    pathInSource: args.pathInSource,
    pathFromProjectRoot: args.pathFromProjectRoot,
    frontmatter: {
      title: args.title,
      authors: [],
      docolin: {
        kind: "tools/docolin",
        type: "guide",
        status: "stable",
        language: "en",
        applies_to: [],
        prev: args.prev,
      },
    } as unknown as ImportedDoco["frontmatter"],
    body: args.body,
    sitemap: null,
    sitemapBasePath: null,
  };
}

const emptySource: LocalFileSource = {
  live: false,
  listFiles: () => Promise.resolve([]),
  readText: () => Promise.resolve(null),
  readBlob: () => Promise.resolve(null),
};

describe("renderPreviewDoco Mintlify root-absolute links and nav fragments", () => {
  it("emits broken-link warnings for missing Mintlify root-absolute targets including /", async () => {
    const intro = makeDoco({
      pathInSource: "docs/intro.mdx",
      pathFromProjectRoot: "intro",
      title: "Intro",
      body: "Go [Home](/), [Missing](/missing#sec), or [Intro](/intro).\n",
    });
    const project: ImportedProject = {
      docos: new Map([["intro", intro]]),
      errors: new Map(),
      effectiveSubpath: "docs",
      mintlify: { iconLibrary: "fontawesome" },
    };

    const result = await renderPreviewDoco(intro, {
      projectId: "local-1",
      projectName: "Manual",
      source: emptySource,
      project,
      resolveAuthors: () => Promise.resolve([]),
    });

    expect(result.warnings).toEqual([
      { kind: "broken-link", detail: "/" },
      { kind: "broken-link", detail: "/missing" },
    ]);
    result.revoke();
  });

  it("does not warn for Mintlify / when a root index exists and preserves nav fragments", async () => {
    const index = makeDoco({
      pathInSource: "docs/index.mdx",
      pathFromProjectRoot: "index",
      title: "Home",
      body: "Welcome.\n",
    });
    const guide = makeDoco({
      pathInSource: "docs/guide.mdx",
      pathFromProjectRoot: "guide",
      title: "Guide",
      body: "Back [Home](/#install).\n",
      prev: "/#install",
    });
    const project: ImportedProject = {
      docos: new Map([
        ["index", index],
        ["guide", guide],
      ]),
      errors: new Map(),
      effectiveSubpath: "docs",
      mintlify: { iconLibrary: "fontawesome" },
    };

    const result = await renderPreviewDoco(guide, {
      projectId: "local-1",
      projectName: "Manual",
      source: emptySource,
      project,
      resolveAuthors: () => Promise.resolve([]),
    });

    expect(result.warnings).toEqual([]);
    expect(result.data.doco.prevNav).toEqual({
      kind: "resolved",
      title: "Home",
      kindPath: "tools/docolin",
      href: "/preview/local-1#install",
    });
    result.revoke();
  });
});
