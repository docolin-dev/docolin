import { describe, it, expect } from "bun:test";
import { baseLocale, locales } from "$paraglide/runtime";
import { SITE_URL } from "$lib/site";
import {
  pathFromSourcePath,
  stripDocExtension,
  rebuildPathInSource,
  parseVersionRef,
  publicLatestUrls,
} from "./doco-urls";

describe("stripDocExtension", () => {
  it("drops .md and .mdx, case-insensitive", () => {
    expect(stripDocExtension("a/b.md")).toBe("a/b");
    expect(stripDocExtension("a/b.mdx")).toBe("a/b");
    expect(stripDocExtension("a/b.MDX")).toBe("a/b");
    expect(stripDocExtension("a/b")).toBe("a/b");
    expect(stripDocExtension("a/b.png")).toBe("a/b.png");
  });
});

describe("pathFromSourcePath", () => {
  it("strips the subpath and the .md extension", () => {
    expect(pathFromSourcePath("docs/intro.md", "docs")).toBe("intro");
    expect(pathFromSourcePath("guides/install.md", null)).toBe("guides/install");
  });

  it("strips a Mintlify .mdx extension", () => {
    // The bug this guards: .mdx was left on, so URLs became `/…/mcp.mdx`.
    expect(pathFromSourcePath("apps/docs/devtools/mcp.mdx", "apps/docs")).toBe("devtools/mcp");
    expect(pathFromSourcePath("overview.mdx", null)).toBe("overview");
  });
});

describe("rebuildPathInSource", () => {
  it("builds the .md form (resolveDocoIdentity also tries the .mdx sibling)", () => {
    expect(rebuildPathInSource("devtools/mcp", "apps/docs")).toBe("apps/docs/devtools/mcp.md");
    expect(rebuildPathInSource("intro", null)).toBe("intro.md");
  });
});

describe("parseVersionRef", () => {
  it("returns no ref for a plain path", () => {
    expect(parseVersionRef("intro")).toEqual({ pathPart: "intro", versionRef: null });
  });

  it("reads an @N versionNumber suffix", () => {
    expect(parseVersionRef("intro@7")).toEqual({
      pathPart: "intro",
      versionRef: { kind: "number", value: 7 },
    });
  });

  it("reads a 4+ char lowercase hex SHA prefix", () => {
    expect(parseVersionRef("intro@a3b4c5d")).toEqual({
      pathPart: "intro",
      versionRef: { kind: "sha", value: "a3b4c5d" },
    });
  });

  it("reads a tag-shaped suffix as a tag candidate", () => {
    // The route looks these up against versions.versionTag.
    expect(parseVersionRef("intro@v2.3.0")).toEqual({
      pathPart: "intro",
      versionRef: { kind: "tag", value: "v2.3.0" },
    });
    expect(parseVersionRef("intro@release-2026")).toEqual({
      pathPart: "intro",
      versionRef: { kind: "tag", value: "release-2026" },
    });
  });

  it("prefers number over tag, and SHA prefix over tag", () => {
    // All-digits stays a versionNumber even though "42" is technically tag-shaped.
    expect(parseVersionRef("intro@42").versionRef).toEqual({ kind: "number", value: 42 });
    // All-lowercase-hex stays a SHA prefix even though it is also tag-shaped.
    expect(parseVersionRef("intro@abcdef").versionRef).toEqual({ kind: "sha", value: "abcdef" });
  });

  it("does not treat a tag containing forbidden chars as a version ref", () => {
    // Spaces / special chars: keep the @ in the path, don't try to ref.
    expect(parseVersionRef("intro@hello world")).toEqual({
      pathPart: "intro@hello world",
      versionRef: null,
    });
  });

  it("ignores a trailing empty @ suffix", () => {
    expect(parseVersionRef("intro@")).toEqual({ pathPart: "intro@", versionRef: null });
  });
});

describe("publicLatestUrls", () => {
  it("emits HTML and canonical SvelteKit __data.json purge targets for every locale", () => {
    const urls = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "intro",
    });

    expect(urls.length).toBe(locales.length * 2);
    for (const loc of locales) {
      const prefix = loc === baseLocale ? "" : `/${loc}`;
      const base = `${SITE_URL}${prefix}/docolin/docolin/intro`;
      expect(urls).toContain(base);
      expect(urls).toContain(`${base}/__data.json?x-sveltekit-invalidated=01`);
    }
  });

  it("matches SvelteKit's .html__data.json suffix rule for .html-ending doco paths", () => {
    const urls = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "guide.html",
    });

    expect(urls.length).toBe(locales.length * 2);
    for (const loc of locales) {
      const prefix = loc === baseLocale ? "" : `/${loc}`;
      const base = `${SITE_URL}${prefix}/docolin/docolin/guide.html`;
      expect(urls).toContain(base);
      expect(urls).toContain(`${base}__data.json?x-sveltekit-invalidated=01`);
      expect(urls).not.toContain(`${base}/__data.json?x-sveltekit-invalidated=01`);
    }
  });

  it("percent-encodes path-breaking characters (#, ?, %, spaces) while keeping URL-safe characters like +", () => {
    const urls = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "guides/faq#install?v=1 100% c++",
    });

    const expectedEncoded = "guides/faq%23install%3Fv=1%20100%25%20c++";
    expect(urls).toContain(`${SITE_URL}/docolin/docolin/${expectedEncoded}`);
    expect(urls).toContain(
      `${SITE_URL}/docolin/docolin/${expectedEncoded}/__data.json?x-sveltekit-invalidated=01`,
    );
    for (const rawUrl of urls) {
      const parsed = new URL(rawUrl);
      expect(parsed.hash).toBe("");
      if (rawUrl.includes("__data.json")) {
        expect(parsed.search).toBe("?x-sveltekit-invalidated=01");
      } else {
        expect(parsed.search).toBe("");
      }
    }
  });
});
