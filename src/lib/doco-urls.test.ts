import { describe, it, expect } from "bun:test";
import { baseLocale, locales } from "$paraglide/runtime";
import { SITE_URL } from "$lib/site";
import {
  pathFromSourcePath,
  stripDocExtension,
  rebuildPathInSource,
  parseVersionRef,
  isProjectIndexPath,
  docoPublicPath,
  canonicalAlternateLinks,
  canonicalDocoPagePathnames,
  canonicalDocoDataPathnames,
  publicLatestUrls,
  discussionUrls,
  discussionEditHistoryUrl,
  encodePathSegments,
  canonicalDocoPreviewSearch,
  parseDocoPreviewTarget,
  isCanonicalDiscussionListSearch,
  isCanonicalDiscussionThreadRequest,
  isCanonicalLocalizedPathname,
  isCanonicalUuid,
  rawUrlSearch,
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
  it("purges localized stats HTML and data when a stem changes owners", () => {
    for (const path of ["guide", "sub/guide.html"]) {
      const urls = publicLatestUrls({ orgSlug: "o", projectSlug: "p", pathFromProjectRoot: path });
      for (const loc of locales) {
        const html = SITE_URL + (loc === baseLocale ? "" : "/" + loc) + "/stats/o/p/" + path;
        expect(urls).toContain(html);
        expect(urls).toContain(
          html + (path.endsWith(".html") ? "" : "/") + "__data.json?x-sveltekit-invalidated=01",
        );
      }
    }
  });
  it("emits HTML, canonical __data.json, OG card, preview, and raw markdown purge targets", () => {
    const urls = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "intro",
    });

    expect(urls.length).toBe(locales.length * 4 + 3);
    for (const loc of locales) {
      const prefix = loc === baseLocale ? "" : `/${loc}`;
      const base = `${SITE_URL}${prefix}/docolin/docolin/intro`;
      expect(urls).toContain(base);
      expect(urls).toContain(`${base}/__data.json?x-sveltekit-invalidated=01`);
    }
    expect(urls).toContain(`${SITE_URL}/og/doco/docolin/docolin/intro`);
    expect(urls).toContain(
      `${SITE_URL}/api/doco-preview?url=${encodeURIComponent("/docolin/docolin/intro")}`,
    );
    expect(urls).toContain(`${SITE_URL}/raw/docolin/docolin/intro`);
  });

  it("matches SvelteKit's .html__data.json suffix rule for .html-ending doco paths", () => {
    const urls = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "guide.html",
    });

    expect(urls.length).toBe(locales.length * 4 + 3);
    for (const loc of locales) {
      const prefix = loc === baseLocale ? "" : `/${loc}`;
      const base = `${SITE_URL}${prefix}/docolin/docolin/guide.html`;
      expect(urls).toContain(base);
      expect(urls).toContain(`${base}__data.json?x-sveltekit-invalidated=01`);
      expect(urls).not.toContain(`${base}/__data.json?x-sveltekit-invalidated=01`);
    }
    expect(urls).toContain(`${SITE_URL}/og/doco/docolin/docolin/guide.html`);
    expect(urls).toContain(
      `${SITE_URL}/api/doco-preview?url=${encodeURIComponent("/docolin/docolin/guide.html")}`,
    );
    expect(urls).toContain(`${SITE_URL}/raw/docolin/docolin/guide.html`);
  });

  it("percent-encodes path-breaking characters (#, ?, %, spaces) consistently across variants", () => {
    const rawPath = "guides/faq#install?v=1 100% c++";
    const urls = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: rawPath,
    });

    const expectedEncoded = "guides/faq%23install%3Fv=1%20100%25%20c++";
    const expectedOgPath = encodePathSegments(`docolin/docolin/${rawPath}`);
    expect(urls).toContain(`${SITE_URL}/docolin/docolin/${expectedEncoded}`);
    expect(urls).toContain(
      `${SITE_URL}/docolin/docolin/${expectedEncoded}/__data.json?x-sveltekit-invalidated=01`,
    );
    expect(urls).toContain(`${SITE_URL}/og/doco/${expectedOgPath}`);
    expect(urls).toContain(
      `${SITE_URL}/api/doco-preview?url=${encodeURIComponent(`/docolin/docolin/${expectedEncoded}`)}`,
    );
    expect(urls).toContain(`${SITE_URL}/raw/docolin/docolin/${expectedEncoded}`);
    for (const rawUrl of urls) {
      const parsed = new URL(rawUrl);
      expect(parsed.hash).toBe("");
      if (rawUrl.includes("__data.json")) {
        expect(parsed.search).toBe("?x-sveltekit-invalidated=01");
      } else if (parsed.pathname === "/api/doco-preview") {
        expect(parsed.searchParams.get("url")).toBe(`/docolin/docolin/${expectedEncoded}`);
      } else {
        expect(parsed.search).toBe("");
      }
    }
  });
  it("emits both bare /{org}/{project} and /{org}/{project}/index purge targets for project-root index", () => {
    const urls = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "index",
    });

    expect(urls.length).toBe(locales.length * 6 + 4);
    for (const loc of locales) {
      const prefix = loc === baseLocale ? "" : `/${loc}`;
      expect(urls).toContain(`${SITE_URL}${prefix}/docolin/docolin`);
      expect(urls).toContain(
        `${SITE_URL}${prefix}/docolin/docolin/__data.json?x-sveltekit-invalidated=01`,
      );
      expect(urls).toContain(`${SITE_URL}${prefix}/docolin/docolin/index`);
      expect(urls).toContain(
        `${SITE_URL}${prefix}/docolin/docolin/index/__data.json?x-sveltekit-invalidated=01`,
      );
    }
    expect(urls).toContain(`${SITE_URL}/og/doco/docolin/docolin/index`);
    expect(urls).toContain(
      `${SITE_URL}/api/doco-preview?url=${encodeURIComponent("/docolin/docolin/index")}`,
    );
    expect(urls).toContain(`${SITE_URL}/raw/docolin/docolin/index`);
    expect(urls).toContain(`${SITE_URL}/raw/docolin/docolin`);

    // Nested folder index must NOT collapse to the parent path.
    const nestedUrls = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "guides/index",
    });
    expect(nestedUrls.length).toBe(locales.length * 4 + 3);
    expect(nestedUrls).not.toContain(`${SITE_URL}/docolin/docolin/guides`);
  });

  it("maps project-root index to bare /{org}/{project} in docoPublicPath and canonicalDocoDataPathnames", () => {
    expect(isProjectIndexPath("index")).toBe(true);
    expect(isProjectIndexPath("guides/index")).toBe(false);
    expect(isProjectIndexPath("Index")).toBe(false);

    expect(docoPublicPath("docolin", "docolin", "index")).toBe("/docolin/docolin");
    expect(docoPublicPath("docolin", "docolin", "guides/index")).toBe(
      "/docolin/docolin/guides/index",
    );
    expect(docoPublicPath("docolin", "docolin", "intro")).toBe("/docolin/docolin/intro");

    expect(
      canonicalDocoDataPathnames({
        orgSlug: "docolin",
        projectSlug: "docolin",
        pathFromProjectRoot: "index",
      }),
    ).toEqual(["/docolin/docolin/__data.json", "/docolin/docolin/index/__data.json"]);
    expect(
      canonicalDocoDataPathnames({
        orgSlug: "docolin",
        projectSlug: "docolin",
        pathFromProjectRoot: "guides/index",
      }),
    ).toEqual(["/docolin/docolin/guides/index/__data.json"]);

    expect(
      canonicalDocoPagePathnames({
        orgSlug: "docolin",
        projectSlug: "docolin",
        pathFromProjectRoot: "index",
      }),
    ).toEqual(["/docolin/docolin", "/docolin/docolin/index"]);
    expect(
      canonicalDocoPagePathnames({
        orgSlug: "docolin",
        projectSlug: "docolin",
        pathFromProjectRoot: "guides/faq#1",
      }),
    ).toEqual(["/docolin/docolin/guides/faq%231"]);
  });

  it("emits canonical-aligned hreflang alternates for bare index and encoded paths", () => {
    const bareAlts = canonicalAlternateLinks("/docolin/docolin");
    expect(bareAlts.length).toBe(locales.length);
    for (const loc of locales) {
      const prefix = loc === baseLocale ? "" : `/${loc}`;
      expect(bareAlts).toContainEqual({ loc, href: `${SITE_URL}${prefix}/docolin/docolin` });
    }

    const encodedAlts = canonicalAlternateLinks("/docolin/docolin/guides/faq%231");
    for (const loc of locales) {
      const prefix = loc === baseLocale ? "" : `/${loc}`;
      expect(encodedAlts).toContainEqual({
        loc,
        href: `${SITE_URL}${prefix}/docolin/docolin/guides/faq%231`,
      });
    }
  });
});

describe("discussionUrls", () => {
  it("emits localized list filter variants and raw list endpoints when ref is omitted", () => {
    const urls = discussionUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "guides/faq#1",
    });

    const encodedBase = "docolin/docolin/guides/faq%231/discussions";
    expect(urls.length).toBe(locales.length * 4 + 4 + 1);
    for (const loc of locales) {
      const prefix = loc === baseLocale ? "" : `/${loc}`;
      expect(urls).toContain(`${SITE_URL}${prefix}/${encodedBase}`);
      expect(urls).toContain(`${SITE_URL}${prefix}/${encodedBase}?status=open`);
      expect(urls).toContain(`${SITE_URL}${prefix}/${encodedBase}?status=closed`);
      expect(urls).toContain(`${SITE_URL}${prefix}/${encodedBase}?status=all`);
    }
    expect(urls).toContain(`${SITE_URL}/raw/${encodedBase}`);
    expect(urls).toContain(`${SITE_URL}/raw/${encodedBase}?status=open`);
    expect(urls).toContain(`${SITE_URL}/raw/${encodedBase}?status=closed`);
    expect(urls).toContain(`${SITE_URL}/raw/${encodedBase}?status=all`);
    expect(urls).toContain(`${SITE_URL}/raw/docolin/docolin/guides/faq%231`);
  });

  it("emits localized thread pages and raw thread markdown when ref is supplied", () => {
    const urls = discussionUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "intro",
      ref: "7-broken-link",
    });

    expect(urls.length).toBe(locales.length + 1);
    for (const loc of locales) {
      const prefix = loc === baseLocale ? "" : `/${loc}`;
      expect(urls).toContain(
        `${SITE_URL}${prefix}/docolin/docolin/intro/discussions/7-broken-link`,
      );
    }
    expect(urls).toContain(`${SITE_URL}/raw/docolin/docolin/intro/discussions/7-broken-link`);
  });

  it("also purges /raw/{org}/{project} for project-root index discussions", () => {
    const urls = discussionUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "index",
    });

    expect(urls.length).toBe(locales.length * 4 + 4 + 2);
    expect(urls).toContain(`${SITE_URL}/raw/docolin/docolin/index`);
    expect(urls).toContain(`${SITE_URL}/raw/docolin/docolin`);
    expect(urls).toContain(`${SITE_URL}/docolin/docolin/index/discussions`);
    expect(urls).not.toContain(`${SITE_URL}/docolin/docolin/discussions`);
  });
});

describe("parseDocoPreviewTarget and canonicalDocoPreviewSearch", () => {
  it("round-trips special-character, apostrophe, and non-ASCII preview URLs from publicLatestUrls", () => {
    for (const rawPath of [
      "guides/faq#install?v=1 100% c++",
      "guides/pango's-guide",
      "guides/café",
    ]) {
      const previewUrl = publicLatestUrls({
        orgSlug: "docolin",
        projectSlug: "docolin",
        pathFromProjectRoot: rawPath,
      }).find((u) => u.includes("/api/doco-preview"));
      expect(previewUrl).toBeDefined();
      if (previewUrl === undefined) throw new Error("missing preview URL");
      const parsedUrl = new URL(previewUrl);
      const urlParam = parsedUrl.searchParams.get("url");
      expect(urlParam).not.toBeNull();
      if (urlParam === null) throw new Error("missing url param");
      expect(parsedUrl.search).toBe(canonicalDocoPreviewSearch(urlParam));
      expect(parseDocoPreviewTarget(urlParam)).toEqual({
        ok: true,
        orgSlug: "docolin",
        projectSlug: "docolin",
        pathFromProjectRoot: rawPath,
      });
    }
  });

  it("maps 2-segment /{org}/{project} targets to the project-root index", () => {
    expect(parseDocoPreviewTarget("/docolin/docolin")).toEqual({
      ok: true,
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: "index",
    });
  });

  it("rejects missing, malformed, slash-smuggling, and too-short targets", () => {
    expect(parseDocoPreviewTarget(null)).toEqual({ ok: false, status: 400 });
    expect(parseDocoPreviewTarget("docolin/docolin/intro")).toEqual({ ok: false, status: 400 });
    expect(parseDocoPreviewTarget("/docolin")).toEqual({ ok: false, status: 404 });
    expect(parseDocoPreviewTarget("/docolin/docolin/bad%ZZ")).toEqual({ ok: false, status: 400 });
    expect(parseDocoPreviewTarget("/docolin/docolin/a%2Fb")).toEqual({ ok: false, status: 400 });
  });
});

describe("discussion cache and edit-history helpers", () => {
  it("builds edit-history purge URLs matching /api/discussions/edits/[kind]/[id]", () => {
    expect(discussionEditHistoryUrl("discussion", "disc-1")).toBe(
      `${SITE_URL}/api/discussions/edits/discussion/disc-1`,
    );
    expect(discussionEditHistoryUrl("reply", "reply-2")).toBe(
      `${SITE_URL}/api/discussions/edits/reply/reply-2`,
    );
  });

  it("recognizes only canonical discussion list and thread requests", () => {
    expect(isCanonicalDiscussionListSearch("")).toBe(true);
    expect(isCanonicalDiscussionListSearch("?status=open")).toBe(true);
    expect(isCanonicalDiscussionListSearch("?status=closed")).toBe(true);
    expect(isCanonicalDiscussionListSearch("?status=all")).toBe(true);
    expect(isCanonicalDiscussionListSearch("?status=resolved")).toBe(false);
    expect(isCanonicalDiscussionListSearch("?status=open&utm=1")).toBe(false);

    expect(isCanonicalDiscussionThreadRequest("7-broken-link", "7-broken-link", "")).toBe(true);
    expect(isCanonicalDiscussionThreadRequest("7", "7-broken-link", "")).toBe(false);
    expect(isCanonicalDiscussionThreadRequest("7-old", "7-broken-link", "")).toBe(false);
    expect(isCanonicalDiscussionThreadRequest("7-broken-link", "7-broken-link", "?")).toBe(false);
    expect(isCanonicalDiscussionThreadRequest("7-broken-link", "7-broken-link", "?utm=1")).toBe(
      false,
    );
  });

  it("extracts raw query strings including a bare trailing question mark", () => {
    expect(rawUrlSearch(new URL("https://docolin.com/a"))).toBe("");
    expect(rawUrlSearch(new URL("https://docolin.com/a#frag"))).toBe("");
    expect(rawUrlSearch(new URL("https://docolin.com/a?"))).toBe("?");
    expect(rawUrlSearch(new URL("https://docolin.com/a?#frag"))).toBe("?");
    expect(rawUrlSearch(new URL("https://docolin.com/a?status=open#frag"))).toBe("?status=open");
  });

  it("accepts only canonical lowercase hyphenated UUIDs", () => {
    expect(isCanonicalUuid("00000000-0000-4000-8000-0000000000ab")).toBe(true);
    expect(isCanonicalUuid("00000000-0000-4000-8000-0000000000AB")).toBe(false);
    expect(isCanonicalUuid("000000000000400080000000000000ab")).toBe(false);
    expect(isCanonicalUuid("{00000000-0000-4000-8000-0000000000ab}")).toBe(false);
    expect(isCanonicalUuid("not-a-uuid")).toBe(false);
  });

  it("matches only purged localized pathnames and rejects explicit base-locale prefixes", () => {
    const base = "/docolin/docolin/intro/discussions";
    expect(isCanonicalLocalizedPathname(base, base)).toBe(true);
    for (const loc of locales) {
      if (loc === baseLocale) {
        expect(isCanonicalLocalizedPathname(`/${loc}${base}`, base)).toBe(false);
      } else {
        expect(isCanonicalLocalizedPathname(`/${loc}${base}`, base)).toBe(true);
      }
    }
    expect(isCanonicalLocalizedPathname("/docolin/docolin/%69ntro/discussions", base)).toBe(false);
  });
});
