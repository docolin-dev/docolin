import { afterEach, describe, expect, it, mock } from "bun:test";
import { neonConfig } from "@neondatabase/serverless";

void mock.module("$env/dynamic/private", () => ({ env: {} }));
void mock.module("$app/environment", () => ({
  browser: false,
  building: false,
  dev: false,
  version: "test-build-1",
}));

const { createRequestDb, runWithDb } = await import("./db");
const { load: loadDoco } = await import("../../routes/[org=org]/[project]/[...path]/+page.server");
const { load: loadBrowse } = await import("../../routes/browse/+page.server");
const { load: loadKind } = await import("../../routes/[root=kind]/[...rest]/+page.server");
const { GET: getRawDoco } = await import("../../routes/raw/[org]/[project]/[...path]/+server");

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

function makeDocoVersionRow(overrides?: {
  matchingDocoCount?: number;
  commitSha?: string | null;
  deletedAt?: string | null;
}): unknown[] {
  const sha = overrides?.commitSha !== undefined ? overrides.commitSha : "a".repeat(40);
  return [
    "docolin",
    "Docolin",
    "docolin",
    "Docolin",
    "00000000-0000-0000-0000-000000000010",
    "docs",
    "https://github.com/docolin-dev/docolin",
    "main",
    "00000000-0000-0000-0000-000000000020",
    "docs/intro.md",
    overrides?.deletedAt ?? null,
    overrides?.matchingDocoCount ?? 1,
    "00000000-0000-0000-0000-000000000030",
    1,
    sha,
    "v1.0",
    "Intro",
    "Getting started",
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
    "# Hello\n\nBody text.",
    "{}",
    null,
    null,
    null,
    "[]",
    "3",
    "0.92",
    null,
    "2026-05-01T00:00:00.000Z",
    "t",
  ];
}

describe("public route cache-header error safety", () => {
  it("does not set a public cache-control header when doco viewer Round Trip 2 fails", async () => {
    let callCount = 0;
    neonConfig.fetchFunction = () => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(neonJson([makeDocoVersionRow()], DOCO_VERSION_FIELDS));
      }
      return Promise.reject(new Error("simulated neon timeout on round trip 2"));
    };

    const recordedHeaders: Record<string, string>[] = [];
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");

    await runWithDb(handle.db, async () => {
      let threw = false;
      try {
        await loadDoco({
          params: { org: "docolin", project: "docolin", path: "intro" },
          request: new Request(
            "https://docolin.com/docolin/docolin/intro/__data.json?x-sveltekit-invalidated=01",
          ),
          isDataRequest: true,
          setHeaders: (headers: Record<string, string>) => {
            recordedHeaders.push(headers);
          },
        } as never);
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    });
    await handle.close();

    expect(recordedHeaders).toEqual([]);
  });

  it("wires request.url search into docoViewerCacheControl on successful doco loads", async () => {
    const versionListFields: PgField[] = [
      { name: "version_number", dataTypeID: PG_INT4 },
      { name: "commit_sha", dataTypeID: PG_TEXT },
      { name: "version_tag", dataTypeID: PG_TEXT },
      { name: "published_at", dataTypeID: PG_TIMESTAMPTZ },
      { name: "verification_stamp_count", dataTypeID: PG_INT4 },
      { name: "verification_score", dataTypeID: PG_FLOAT8 },
    ];

    async function loadAndGetCacheHeader(path: string, url: string): Promise<string | undefined> {
      let callCount = 0;
      neonConfig.fetchFunction = () => {
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve(neonJson([makeDocoVersionRow()], DOCO_VERSION_FIELDS));
        }
        return Promise.resolve(
          neonJson(
            [[1, "a".repeat(40), "v1.0", "2026-05-01T00:00:00.000Z", 3, 0.92]],
            versionListFields,
          ),
        );
      };
      let cacheControl: string | undefined;
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      await runWithDb(handle.db, async () => {
        await loadDoco({
          params: { org: "docolin", project: "docolin", path },
          request: new Request(url),
          isDataRequest: true,
          setHeaders: (headers: Record<string, string>) => {
            cacheControl = headers["cache-control"];
          },
        } as never);
      });
      await handle.close();
      return cacheControl;
    }

    expect(
      await loadAndGetCacheHeader(
        "intro",
        "https://docolin.com/docolin/docolin/intro/__data.json?x-sveltekit-invalidated=01",
      ),
    ).toBe("public, max-age=0, s-maxage=86400, stale-while-revalidate=604800");

    expect(
      await loadAndGetCacheHeader(
        "intro@1",
        "https://docolin.com/docolin/docolin/intro@1/__data.json?x-sveltekit-invalidated=01",
      ),
    ).toBe("public, max-age=0, s-maxage=300, stale-while-revalidate=3600");

    expect(
      await loadAndGetCacheHeader(
        "intro",
        "https://docolin.com/docolin/docolin/intro/__data.json?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01",
      ),
    ).toBe("private, no-store");

    expect(
      await loadAndGetCacheHeader(
        "intro",
        "https://docolin.com/docolin/docolin/intro/__data.json?x-sveltekit-invalidated=01&foo=bar",
      ),
    ).toBe("private, no-store");

    // Non-canonical encoding or wrong .html suffix must not be admitted to the
    // 24h latest data cache because sync only purges the canonical form.
    expect(
      await loadAndGetCacheHeader(
        "intro",
        "https://docolin.com/docolin/docolin/%69ntro/__data.json?x-sveltekit-invalidated=01",
      ),
    ).toBe("private, no-store");
  });

  it("does not set a public cache-control header when /browse DB queries fail", async () => {
    neonConfig.fetchFunction = () => Promise.reject(new Error("simulated neon timeout"));

    const recordedHeaders: Record<string, string>[] = [];
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");

    await runWithDb(handle.db, async () => {
      let threw = false;
      try {
        await loadBrowse({
          isDataRequest: true,
          setHeaders: (headers: Record<string, string>) => {
            recordedHeaders.push(headers);
          },
        } as never);
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    });
    await handle.close();

    expect(recordedHeaders).toEqual([]);
  });

  it("does not cache /[root=kind]/[...rest] publicly when DB fails or /api/search returns !res.ok", async () => {
    // Case 1: DB error rejects before return -> no public cache header set.
    neonConfig.fetchFunction = () => Promise.reject(new Error("simulated neon timeout"));
    const errorHeaders: Record<string, string>[] = [];
    const handle1 = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle1.db, async () => {
      let threw = false;
      try {
        await loadKind({
          params: { root: "tools", rest: "docolin" },
          fetch: () => Promise.resolve(new Response(JSON.stringify({ results: [], total: 0 }))),
          isDataRequest: true,
          setHeaders: (headers: Record<string, string>) => {
            errorHeaders.push(headers);
          },
        } as never);
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    });
    await handle1.close();
    expect(errorHeaders).toEqual([]);

    // Case 2: /api/search returns 500 -> fallback empty payload must NOT be edge-cached.
    neonConfig.fetchFunction = () =>
      Promise.resolve(
        neonJson(
          [],
          [
            { name: "display_path", dataTypeID: PG_TEXT },
            { name: "description", dataTypeID: PG_TEXT },
          ],
        ),
      );
    const failedSearchHeaders: Record<string, string>[] = [];
    const handle2 = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle2.db, async () => {
      await loadKind({
        params: { root: "tools", rest: "docolin" },
        fetch: () => Promise.resolve(new Response("upstream error", { status: 500 })),
        isDataRequest: true,
        setHeaders: (headers: Record<string, string>) => {
          failedSearchHeaders.push(headers);
        },
      } as never);
    });
    await handle2.close();
    expect(failedSearchHeaders).toEqual([{ "cache-control": "private, no-store" }]);
  });
});

describe("/raw/[org]/[project]/[...path] cache gating", () => {
  const fullSha = "a".repeat(40);

  async function invokeRaw(path: string, matchingDocoCount: number): Promise<string | undefined> {
    let callCount = 0;
    neonConfig.fetchFunction = () => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(
          neonJson([makeDocoVersionRow({ matchingDocoCount })], DOCO_VERSION_FIELDS),
        );
      }
      return Promise.resolve(neonJson([], []));
    };

    let cacheControl: string | undefined;
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      await getRawDoco({
        params: { org: "docolin", project: "docolin", path },
        url: new URL(`https://docolin.com/raw/docolin/docolin/${path}`),
        setHeaders: (headers: Record<string, string>) => {
          cacheControl = headers["cache-control"];
        },
      } as never);
    });
    await handle.close();
    return cacheControl;
  }

  it("grants immutable caching only for unique 40-char SHA refs and revalidates all others", async () => {
    expect(await invokeRaw(`intro@${fullSha}`, 1)).toContain("immutable");
    expect(await invokeRaw(`intro@${fullSha}`, 2)).not.toContain("immutable");
    expect(await invokeRaw("intro@1", 1)).not.toContain("immutable");
    expect(await invokeRaw("intro@v1.0", 1)).not.toContain("immutable");
    expect(await invokeRaw("intro", 1)).not.toContain("immutable");
  });
});
