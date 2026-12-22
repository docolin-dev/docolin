import { afterEach, describe, expect, it, mock } from "bun:test";
import { neonConfig } from "@neondatabase/serverless";

void mock.module("$env/dynamic/private", () => ({ env: {} }));

import type { DocoContent } from "./doco-content";

const { createRequestDb, runWithDb } = await import("./db");
const { buildDocoMarkdown, getDocoContent } = await import("./doco-content");

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const originalFetchFunction = neonConfig.fetchFunction as FetchFn | undefined;

afterEach(() => {
  neonConfig.fetchFunction = originalFetchFunction;
});

interface PgField {
  name: string;
  dataTypeID: number;
}

const PG_BOOL = 16;
const PG_INT4 = 23;
const PG_TEXT = 25;
const PG_FLOAT8 = 701;
const PG_TEXT_ARRAY = 1009;
const PG_TIMESTAMPTZ = 1184;
const PG_JSONB = 3802;

function neonJson(rows: unknown[][], fields: PgField[]): Response {
  return new Response(
    JSON.stringify({
      fields,
      rows,
      rowCount: rows.length,
      command: "SELECT",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const DOCO_VERSION_FIELDS: PgField[] = [
  { name: "org_slug", dataTypeID: PG_TEXT },
  { name: "org_display_name", dataTypeID: PG_TEXT },
  { name: "project_slug", dataTypeID: PG_TEXT },
  { name: "project_display_name", dataTypeID: PG_TEXT },
  { name: "git_source_id", dataTypeID: PG_TEXT },
  { name: "subpath", dataTypeID: PG_TEXT },
  { name: "repo_url", dataTypeID: PG_TEXT },
  { name: "default_branch", dataTypeID: PG_TEXT },
  { name: "last_synced_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "paused_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "matched_doco_id", dataTypeID: PG_TEXT },
  { name: "path_in_source", dataTypeID: PG_TEXT },
  { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "matching_doco_count", dataTypeID: PG_INT4 },
  { name: "id", dataTypeID: PG_TEXT },
  { name: "version_number", dataTypeID: PG_INT4 },
  { name: "commit_sha", dataTypeID: PG_TEXT },
  { name: "version_tag", dataTypeID: PG_TEXT },
  { name: "title", dataTypeID: PG_TEXT },
  { name: "description", dataTypeID: PG_TEXT },
  { name: "kind", dataTypeID: PG_TEXT },
  { name: "type", dataTypeID: PG_TEXT },
  { name: "status", dataTypeID: PG_TEXT },
  { name: "difficulty", dataTypeID: PG_TEXT },
  { name: "time_estimate_min_minutes", dataTypeID: PG_INT4 },
  { name: "time_estimate_max_minutes", dataTypeID: PG_INT4 },
  { name: "language", dataTypeID: PG_TEXT },
  { name: "applies_to", dataTypeID: PG_TEXT_ARRAY },
  { name: "aliases", dataTypeID: PG_TEXT_ARRAY },
  { name: "references", dataTypeID: PG_TEXT_ARRAY },
  { name: "superseded_by", dataTypeID: PG_TEXT },
  { name: "body_text", dataTypeID: PG_TEXT },
  { name: "frontmatter_extra", dataTypeID: PG_JSONB },
  { name: "prev_link", dataTypeID: PG_TEXT },
  { name: "next_link", dataTypeID: PG_TEXT },
  { name: "sitemap", dataTypeID: PG_JSONB },
  { name: "authors", dataTypeID: PG_JSONB },
  { name: "verification_stamp_count", dataTypeID: PG_INT4 },
  { name: "verification_score", dataTypeID: PG_FLOAT8 },
  { name: "verification_last_confirmed_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "published_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "is_latest", dataTypeID: PG_BOOL },
];

function captureSql(): {
  queries: { query: string; params: unknown[] }[];
  stub: FetchFn;
} {
  const queries: { query: string; params: unknown[] }[] = [];
  const stub: FetchFn = (_input, init) => {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      query?: string;
      params?: unknown[];
    };
    if (body.query !== undefined) {
      queries.push({ query: body.query, params: body.params ?? [] });
    }
    return Promise.resolve(neonJson([], []));
  };
  return { queries, stub };
}

describe("getDocoContent", () => {
  it("delegates to the matched_doco version-aware CTE in one resolution query", async () => {
    const { queries, stub } = captureSql();
    neonConfig.fetchFunction = stub;

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      const result = await getDocoContent("docolin", "docolin", "intro@1");
      expect(result).toBeNull();
    });
    await handle.close();

    expect(queries.length).toBe(1);
    const lower = queries[0].query.toLowerCase();
    expect(lower).toContain('with "matched_doco" as (');
    expect(lower).toContain(
      'exists (select 1 from "versions" where ("versions"."doco_id" = "docos"."id"',
    );
    expect(lower).toContain('cast(count(*) over () as integer) as "matching_doco_count"');
  });

  it("rejects out-of-range int4 version refs without hitting Postgres", async () => {
    const { queries, stub } = captureSql();
    neonConfig.fetchFunction = stub;

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      const result = await getDocoContent("docolin", "docolin", "intro@9999999999999");
      expect(result).toBeNull();
    });
    await handle.close();

    expect(queries.length).toBe(0);
  });

  it("maps resolved fields and pins deleted-sibling version history URLs with @ref", async () => {
    const sha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        query?: string;
      };
      const sqlText = (body.query ?? "").toLowerCase();
      if (sqlText.includes('with "matched_doco" as (')) {
        return Promise.resolve(
          neonJson(
            [
              [
                "docolin",
                "Docolin",
                "docolin",
                "Docolin",
                "00000000-0000-0000-0000-000000000010",
                "docs",
                "https://github.com/docolin-dev/docolin",
                "main",
                null,
                null,
                "00000000-0000-0000-0000-000000000020",
                "docs/intro.md",
                "2026-06-01T00:00:00.000Z",
                "1",
                "00000000-0000-0000-0000-000000000030",
                "2",
                sha,
                "v2.0",
                "Legacy Intro",
                "Old sibling doc",
                "tools.docolin",
                "guide",
                "current",
                "beginner",
                "5",
                "10",
                "en",
                "{linux}",
                "{old-intro}",
                "{https://example.com/ref}",
                "https://docolin.com/docolin/docolin/intro",
                "Legacy body",
                JSON.stringify({ title: "Legacy Intro", custom: "kept" }),
                null,
                null,
                null,
                JSON.stringify([{ name: "Ada", url: "https://example.com/ada" }]),
                "4",
                "0.88",
                "2026-05-15T00:00:00.000Z",
                "2026-05-01T00:00:00.000Z",
                "t",
              ],
            ],
            DOCO_VERSION_FIELDS,
          ),
        );
      }
      if (sqlText.includes('from "versions"')) {
        return Promise.resolve(
          neonJson(
            [["2", sha, "2026-05-01T00:00:00.000Z", "0.88", "t"]],
            [
              { name: "version_number", dataTypeID: PG_INT4 },
              { name: "commit_sha", dataTypeID: PG_TEXT },
              { name: "published_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "verification_score", dataTypeID: PG_FLOAT8 },
              { name: "is_latest", dataTypeID: PG_BOOL },
            ],
          ),
        );
      }
      return Promise.resolve(neonJson([], []));
    };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const content = await runWithDb(handle.db, () =>
      getDocoContent("docolin", "docolin", `intro@${sha}`),
    );
    await handle.close();

    if (content === null) {
      throw new Error("Expected resolved doco content");
    }
    expect(content.isImmutableVersion).toBe(true);
    expect(content.removedFromSource).toBe(true);
    expect(content.isLatestRequest).toBe(false);
    expect(content.isLatest).toBe(true);
    expect(content.aliases).toEqual(["old-intro"]);
    expect(content.references).toEqual(["https://example.com/ref"]);
    expect(content.supersededBy).toBe("https://docolin.com/docolin/docolin/intro");
    expect(content.frontmatterExtra).toEqual({ title: "Legacy Intro", custom: "kept" });
    expect(content.sourceFileUrl).toBe(
      `https://github.com/docolin-dev/docolin/blob/${sha}/docs/intro.md`,
    );

    const markdown = buildDocoMarkdown(content, "https://docolin.com");
    // Deleted sibling history must stay pinned with @ref instead of pointing at
    // the bare unversioned path (which now resolves to a live sibling).
    expect(markdown).toContain("url: https://docolin.com/docolin/docolin/intro@a1b2c3d");
    expect(markdown).not.toContain("url: https://docolin.com/docolin/docolin/intro\n");
  });

  it("never emits an all-digit SHA suffix that parseVersionRef would misparse as a version number", async () => {
    const { parseVersionRef } = await import("$lib/doco-urls");
    const { versionSuffix } = await import("./doco-content");

    // 7 leading digits followed by a hex letter: must extend past the first a-f char.
    const digitLeadingSha = "1234567a" + "b".repeat(32);
    const suffix = versionSuffix({ commitSha: digitLeadingSha, versionNumber: 2 });
    expect(suffix).toBe("1234567a");
    expect(parseVersionRef(`intro@${suffix}`)).toEqual({
      pathPart: "intro",
      versionRef: { kind: "sha", value: "1234567a" },
    });

    // Pathological all-digit 40-char SHA: must fall back to versionNumber.
    const allDigitSha = "1234567890".repeat(4);
    const fallback = versionSuffix({ commitSha: allDigitSha, versionNumber: 3 });
    expect(fallback).toBe("3");
    expect(parseVersionRef(`intro@${fallback}`)).toEqual({
      pathPart: "intro",
      versionRef: { kind: "number", value: 3 },
    });
  });

  it("pins latest history URL with @ref only when a live .mdx doco is shadowed by a live .md sibling", async () => {
    const mdxSha = "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3";
    const mdxDocoId = "00000000-0000-0000-0000-000000000022";
    const mdSiblingDocoId = "00000000-0000-0000-0000-000000000020";

    const runCase = async (canonicalRow: [string, string, null, string]): Promise<DocoContent> => {
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          query?: string;
        };
        const sqlText = (body.query ?? "").toLowerCase();
        if (sqlText.includes('with "matched_doco" as (')) {
          return Promise.resolve(
            neonJson(
              [
                [
                  "docolin",
                  "Docolin",
                  "docolin",
                  "Docolin",
                  "00000000-0000-0000-0000-000000000010",
                  "docs",
                  "https://github.com/docolin-dev/docolin",
                  "main",
                  null,
                  null,
                  mdxDocoId,
                  "docs/intro.mdx",
                  null,
                  "1",
                  "00000000-0000-0000-0000-000000000032",
                  "3",
                  mdxSha,
                  null,
                  "MDX Intro",
                  "Live MDX sibling",
                  "tools.docolin",
                  "guide",
                  "current",
                  null,
                  null,
                  null,
                  "en",
                  "{}",
                  "{}",
                  "{}",
                  null,
                  "MDX body",
                  "{}",
                  null,
                  null,
                  null,
                  "[]",
                  "0",
                  null,
                  null,
                  "2026-05-02T00:00:00.000Z",
                  "t",
                ],
              ],
              DOCO_VERSION_FIELDS,
            ),
          );
        }
        if (sqlText.includes('from "docos"')) {
          return Promise.resolve(
            neonJson(
              [canonicalRow],
              [
                { name: "id", dataTypeID: PG_TEXT },
                { name: "path_in_source", dataTypeID: PG_TEXT },
                { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "latest_published_version_id", dataTypeID: PG_TEXT },
              ],
            ),
          );
        }
        if (sqlText.includes('from "versions"')) {
          return Promise.resolve(
            neonJson(
              [["3", mdxSha, "2026-05-02T00:00:00.000Z", null, "t"]],
              [
                { name: "version_number", dataTypeID: PG_INT4 },
                { name: "commit_sha", dataTypeID: PG_TEXT },
                { name: "published_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "verification_score", dataTypeID: PG_FLOAT8 },
                { name: "is_latest", dataTypeID: PG_BOOL },
              ],
            ),
          );
        }
        return Promise.resolve(neonJson([], []));
      };

      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      const content = await runWithDb(handle.db, () =>
        getDocoContent("docolin", "docolin", `intro@${mdxSha}`),
      );
      await handle.close();
      if (content === null) throw new Error("Expected resolved doco content");
      return content;
    };

    // Shadowed by live docs/intro.md -> latest history URL stays pinned with @ref.
    const shadowed = await runCase([
      mdSiblingDocoId,
      "docs/intro.md",
      null,
      "00000000-0000-0000-0000-000000000030",
    ]);
    expect(shadowed.isCanonicalLatestIdentity).toBe(false);
    const shadowedMd = buildDocoMarkdown(shadowed, "https://docolin.com");
    expect(shadowedMd).toContain("url: https://docolin.com/docolin/docolin/intro@b2c3d4e");
    expect(shadowedMd).not.toContain("url: https://docolin.com/docolin/docolin/intro\n");

    // Standalone live docs/intro.mdx (canonical identity matches) -> bare latest URL.
    const standalone = await runCase([
      mdxDocoId,
      "docs/intro.mdx",
      null,
      "00000000-0000-0000-0000-000000000032",
    ]);
    expect(standalone.isCanonicalLatestIdentity).toBe(true);
    const standaloneMd = buildDocoMarkdown(standalone, "https://docolin.com");
    expect(standaloneMd).toContain("url: https://docolin.com/docolin/docolin/intro\n");
  });

  it("uses the digit-safe versionSuffix in /api/search hrefs and alternates", async () => {
    const { parseVersionRef } = await import("$lib/doco-urls");
    const { GET: searchGet } = await import("../../routes/api/search/+server");

    const servedSha = "1234567a" + "b".repeat(32);
    const altSha = "7654321c" + "d".repeat(32);
    const docoId = "00000000-0000-0000-0000-000000000020";

    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        query?: string;
      };
      const sqlText = (body.query ?? "").toLowerCase();
      if (sqlText.includes("finalscore")) {
        return Promise.resolve(
          neonJson(
            [
              [
                docoId,
                "00000000-0000-0000-0000-000000000031",
                "tools.docolin",
                "guide",
                "Intro",
                "Getting started",
                "{linux}",
                "en",
                "stable",
                "0.9",
                "900",
                "2026-05-01T00:00:00.000Z",
                "2026-05-01T00:00:00.000Z",
                "docolin",
                "docolin",
                "docs/intro.md",
                "docs",
                "Getting started",
                "1.0",
              ],
            ],
            [
              { name: "docoId", dataTypeID: PG_TEXT },
              { name: "versionId", dataTypeID: PG_TEXT },
              { name: "kind", dataTypeID: PG_TEXT },
              { name: "type", dataTypeID: PG_TEXT },
              { name: "title", dataTypeID: PG_TEXT },
              { name: "description", dataTypeID: PG_TEXT },
              { name: "appliesTo", dataTypeID: PG_TEXT_ARRAY },
              { name: "language", dataTypeID: PG_TEXT },
              { name: "status", dataTypeID: PG_TEXT },
              { name: "verificationScore", dataTypeID: PG_FLOAT8 },
              { name: "verificationRankingScore", dataTypeID: PG_INT4 },
              { name: "verificationLastConfirmedAt", dataTypeID: PG_TIMESTAMPTZ },
              { name: "publishedAt", dataTypeID: PG_TIMESTAMPTZ },
              { name: "orgSlug", dataTypeID: PG_TEXT },
              { name: "projectSlug", dataTypeID: PG_TEXT },
              { name: "pathInSource", dataTypeID: PG_TEXT },
              { name: "subpath", dataTypeID: PG_TEXT },
              { name: "snippet", dataTypeID: PG_TEXT },
              { name: "finalScore", dataTypeID: PG_FLOAT8 },
            ],
          ),
        );
      }
      if (sqlText.includes('from "versions"')) {
        return Promise.resolve(
          neonJson(
            [
              [
                docoId,
                "00000000-0000-0000-0000-000000000033",
                "3",
                "t",
                "{macos}",
                "stable",
                "0.8",
                "2026-05-03T00:00:00.000Z",
                "abcdef1" + "0".repeat(33),
                null,
              ],
              [
                docoId,
                "00000000-0000-0000-0000-000000000032",
                "2",
                "f",
                "{ubuntu}",
                "stable",
                "0.95",
                "2026-05-02T00:00:00.000Z",
                servedSha,
                null,
              ],
              [
                docoId,
                "00000000-0000-0000-0000-000000000031",
                "1",
                "f",
                "{ubuntu}",
                "stable",
                "0.85",
                "2026-05-01T00:00:00.000Z",
                altSha,
                null,
              ],
            ],
            [
              { name: "doco_id", dataTypeID: PG_TEXT },
              { name: "id", dataTypeID: PG_TEXT },
              { name: "version_number", dataTypeID: PG_INT4 },
              { name: "is_latest", dataTypeID: PG_BOOL },
              { name: "applies_to", dataTypeID: PG_TEXT_ARRAY },
              { name: "status", dataTypeID: PG_TEXT },
              { name: "verification_score", dataTypeID: PG_FLOAT8 },
              { name: "published_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "commit_sha", dataTypeID: PG_TEXT },
              { name: "version_tag", dataTypeID: PG_TEXT },
            ],
          ),
        );
      }
      return Promise.resolve(neonJson([], []));
    };

    const headers: Record<string, string> = {};
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const response = await runWithDb(handle.db, () =>
      searchGet({
        url: new URL("https://docolin.com/api/search?q=intro&mode=hybrid&applies_to=ubuntu"),
        platform: undefined,
        setHeaders: (next: Record<string, string>) => {
          Object.assign(headers, next);
        },
      } as never),
    );
    await handle.close();
    expect(headers["cache-control"]).toBe("public, max-age=0, s-maxage=60");

    const payload = (await response.json()) as {
      results: { href: string; alternates: { href: string; label: string }[] }[];
    };
    expect(payload.results.length).toBe(1);
    expect(payload.results[0].href).toBe("/docolin/docolin/intro@1234567a");
    expect(parseVersionRef(payload.results[0].href)).toEqual({
      pathPart: "/docolin/docolin/intro",
      versionRef: { kind: "sha", value: "1234567a" },
    });

    const alt = payload.results[0].alternates.find((entry) => entry.href.includes("7654321"));
    expect(alt?.href).toBe("/docolin/docolin/intro@7654321c");
    expect(alt?.label).toBe("7654321c");
  });
});
