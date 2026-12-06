import { describe, it, expect } from "bun:test";
import {
  barePreviewRedirectHref,
  firstDocoPath,
  hasProjectIndex,
  previewDocoHref,
  resolvePreviewRouteKey,
  type ImportedDoco,
  type ImportedDocoError,
  type ImportedProject,
} from "./import-project";

function makeProject(args: { docos?: string[]; errors?: string[] }): ImportedProject {
  const docos = new Map<string, ImportedDoco>();
  for (const key of args.docos ?? []) {
    docos.set(key, {
      pathInSource: `${key}.md`,
      pathFromProjectRoot: key,
      frontmatter: {} as ImportedDoco["frontmatter"],
      body: "",
      sitemap: null,
      sitemapBasePath: null,
    });
  }
  const errors = new Map<string, ImportedDocoError>();
  for (const key of args.errors ?? []) {
    errors.set(key, {
      pathInSource: `${key}.md`,
      pathFromProjectRoot: key,
      error: { code: "frontmatter_invalid", message: "invalid", details: {} },
    });
  }
  return {
    docos,
    errors,
    effectiveSubpath: null,
    mintlify: null,
  };
}

describe("preview index route helpers", () => {
  it("detects valid or errored project-root index docos", () => {
    expect(hasProjectIndex(makeProject({ docos: ["index", "intro"] }))).toBe(true);
    expect(hasProjectIndex(makeProject({ errors: ["index"], docos: ["intro"] }))).toBe(true);
    expect(hasProjectIndex(makeProject({ docos: ["intro", "guides/index"] }))).toBe(false);
  });

  it("maps project-root index and empty paths to bare /preview/{id}", () => {
    expect(previewDocoHref("local-1", "index")).toBe("/preview/local-1");
    expect(previewDocoHref("local-1", "")).toBe("/preview/local-1");
    expect(previewDocoHref("local-1", null)).toBe("/preview/local-1");
    expect(previewDocoHref("local-1", undefined)).toBe("/preview/local-1");
    expect(previewDocoHref("local-1", "intro")).toBe("/preview/local-1/intro");
    expect(previewDocoHref("local-1", "guides/index")).toBe("/preview/local-1/guides/index");
  });

  it("always resolves empty preview route path to index so missing root index surfaces doco_not_found", () => {
    expect(resolvePreviewRouteKey("")).toBe("index");
    expect(resolvePreviewRouteKey("index")).toBe("index");
    expect(resolvePreviewRouteKey("guides/install")).toBe("guides/install");
  });

  it("prefers valid root index, then first doco, then errored root index in firstDocoPath", () => {
    expect(firstDocoPath(makeProject({ docos: ["intro", "index"] }))).toBe("index");
    expect(firstDocoPath(makeProject({ docos: ["intro"], errors: ["index"] }))).toBe("intro");
    expect(firstDocoPath(makeProject({ errors: ["broken", "index"] }))).toBe("index");
    expect(firstDocoPath(makeProject({}))).toBeNull();
  });

  it("computes bare-route recovery redirect only when landing on empty path without a root index", () => {
    expect(barePreviewRedirectHref("", "local-1", makeProject({ docos: ["guide", "setup"] }))).toBe(
      "/preview/local-1/guide",
    );
    expect(
      barePreviewRedirectHref("", "local-1", makeProject({ docos: ["index", "guide"] })),
    ).toBeNull();
    expect(
      barePreviewRedirectHref("", "local-1", makeProject({ errors: ["index"], docos: ["guide"] })),
    ).toBeNull();
    expect(
      barePreviewRedirectHref("guide", "local-1", makeProject({ docos: ["guide"] })),
    ).toBeNull();
    expect(barePreviewRedirectHref("", "local-1", makeProject({}))).toBeNull();
  });
});
