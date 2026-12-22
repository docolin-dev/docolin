import { afterEach, describe, expect, it, mock } from "bun:test";
import { neonConfig } from "@neondatabase/serverless";

void mock.module("$env/dynamic/private", () => ({ env: {} }));
void mock.module("$app/environment", () => ({
  browser: false,
  building: false,
  dev: false,
  version: "test-build-1",
}));

void mock.module("$lib/og/render", () => ({
  OG_CACHE_MUTABLE: "public, max-age=3600, s-maxage=2592000",
  renderOgCard: (_spec: unknown, options: { cacheControl?: string }) =>
    Promise.resolve(
      new Response("png", {
        status: 200,
        headers: {
          "content-type": "image/png",
          "cache-control": options.cacheControl ?? "public, max-age=3600, s-maxage=2592000",
        },
      }),
    ),
}));

const { createRequestDb, runWithDb } = await import("./db");
const { publicLatestUrls } = await import("$lib/doco-urls");
const { editReply } = await import("./discussions");
const { load: loadDoco } = await import("../../routes/[org=org]/[project]/[...path]/+page.server");
const { load: loadBrowse } = await import("../../routes/browse/+page.server");
const { load: loadKind } = await import("../../routes/[root=kind]/[...rest]/+page.server");
const { GET: getRawDoco } = await import("../../routes/raw/[org]/[project]/[...path]/+server");
const { GET: getOgDoco } = await import("../../routes/og/doco/[org]/[project]/[...path]/+server");
const { GET: getDocoPreview } = await import("../../routes/api/doco-preview/+server");
const { load: loadDiscussions } =
  await import("../../routes/[org=org]/[project]/[...path]/discussions/+page.server");
const { load: loadDiscussionThread } =
  await import("../../routes/[org=org]/[project]/[...path]/discussions/[ref]/+page.server");
const { GET: getRawDiscussions } =
  await import("../../routes/raw/[org]/[project]/[...path]/discussions/+server");
const { GET: getRawDiscussionThread } =
  await import("../../routes/raw/[org]/[project]/[...path]/discussions/[ref]/+server");
const { GET: getDiscussionEdits } =
  await import("../../routes/api/discussions/edits/[kind]/[id]/+server");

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

function makeDocoVersionRow(overrides?: {
  matchingDocoCount?: number;
  commitSha?: string | null;
  deletedAt?: string | null;
  pathInSource?: string;
  prevLink?: string | null;
  nextLink?: string | null;
  syncPausedAt?: string;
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
    "2026-07-16T00:00:00.000Z",
    overrides?.syncPausedAt ?? null,
    "00000000-0000-0000-0000-000000000020",
    overrides?.pathInSource ?? "docs/intro.md",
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
    overrides?.prevLink ?? null,
    overrides?.nextLink ?? null,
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
          url: new URL("https://docolin.com/docolin/docolin/intro"),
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
      const reqUrl = new URL(url);
      const pagePathname = reqUrl.pathname.endsWith("/__data.json")
        ? reqUrl.pathname.slice(0, -"/__data.json".length) || "/"
        : reqUrl.pathname;
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      await runWithDb(handle.db, async () => {
        await loadDoco({
          params: { org: "docolin", project: "docolin", path },
          url: new URL(pagePathname, reqUrl.origin),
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

  it("shows the not-synced note only on the latest version of a paused project", async () => {
    async function loadNotSyncedSince(path: string, syncPausedAt?: string): Promise<unknown> {
      let callCount = 0;
      neonConfig.fetchFunction = () => {
        callCount += 1;
        return Promise.resolve(
          callCount === 1
            ? neonJson([makeDocoVersionRow({ syncPausedAt })], DOCO_VERSION_FIELDS)
            : neonJson([], []),
        );
      };
      const url = `https://docolin.com/docolin/docolin/${path}`;
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      const data = await runWithDb(handle.db, async () =>
        loadDoco({
          params: { org: "docolin", project: "docolin", path },
          url: new URL(url),
          request: new Request(url),
          isDataRequest: false,
          setHeaders: () => undefined,
        } as never),
      );
      await handle.close();
      return (data as { gitSource: { notSyncedSince?: unknown } }).gitSource.notSyncedSince;
    }

    const pausedAt = "2026-08-15T00:00:00.000Z";
    expect(await loadNotSyncedSince("intro", pausedAt)).toBe("2026-07-16T00:00:00.000Z");
    expect(await loadNotSyncedSince("intro@1", pausedAt)).toBeNull();
    expect(await loadNotSyncedSince("intro")).toBeNull();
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

  async function invokeRaw(
    path: string,
    matchingDocoCount: number,
    options?: { pathname?: string; search?: string },
  ): Promise<string | undefined> {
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

    const pathname = options?.pathname ?? `/raw/docolin/docolin/${path}`;
    const search = options?.search ?? "";
    let cacheControl: string | undefined;
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      await getRawDoco({
        params: { org: "docolin", project: "docolin", path },
        url: new URL(`https://docolin.com${pathname}${search}`),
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
    expect(await invokeRaw("intro", 1)).toContain("public,");
    expect(await invokeRaw("intro", 1)).not.toContain("immutable");
    expect(await invokeRaw("intro", 1, { pathname: "/fr/raw/docolin/docolin/intro" })).toBe(
      "private, no-store",
    );
    expect(await invokeRaw("intro", 1, { pathname: "/raw/docolin/docolin/%69ntro" })).toBe(
      "private, no-store",
    );
    expect(await invokeRaw("intro", 1, { search: "?" })).toBe("private, no-store");
    expect(await invokeRaw("intro", 1, { search: "?utm=1" })).toBe("private, no-store");
  });
});

const PROJECT_FIELDS: PgField[] = [
  { name: "org_slug", dataTypeID: PG_TEXT },
  { name: "org_display_name", dataTypeID: PG_TEXT },
  { name: "owner_org_id", dataTypeID: PG_TEXT },
  { name: "owner_org_admin_user_id", dataTypeID: PG_TEXT },
  { name: "project_id", dataTypeID: PG_TEXT },
  { name: "project_slug", dataTypeID: PG_TEXT },
  { name: "project_display_name", dataTypeID: PG_TEXT },
  { name: "git_source_id", dataTypeID: PG_TEXT },
  { name: "subpath", dataTypeID: PG_TEXT },
  { name: "repo_url", dataTypeID: PG_TEXT },
  { name: "default_branch", dataTypeID: PG_TEXT },
];

const PROJECT_ROW: unknown[] = [
  "docolin",
  "Docolin",
  "00000000-0000-0000-0000-000000000001",
  "00000000-0000-0000-0000-000000000002",
  "00000000-0000-0000-0000-000000000003",
  "docolin",
  "Docolin",
  "00000000-0000-0000-0000-000000000010",
  "docs",
  "https://github.com/docolin-dev/docolin",
  "main",
];

const DOCO_IDENTITY_FIELDS: PgField[] = [
  { name: "id", dataTypeID: PG_TEXT },
  { name: "path_in_source", dataTypeID: PG_TEXT },
  { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "latest_published_version_id", dataTypeID: PG_TEXT },
];

const PROJECT_DOCO_FIELDS: PgField[] = [...PROJECT_FIELDS, ...DOCO_IDENTITY_FIELDS];

const THREAD_FIELDS: PgField[] = [
  { name: "id", dataTypeID: PG_TEXT },
  { name: "number", dataTypeID: PG_INT4 },
  { name: "title", dataTypeID: PG_TEXT },
  { name: "status", dataTypeID: PG_TEXT },
  { name: "pinned_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "answered_reply_id", dataTypeID: PG_TEXT },
  { name: "body_text", dataTypeID: PG_TEXT },
  { name: "created_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "created_by_user_id", dataTypeID: PG_TEXT },
  { name: "handle", dataTypeID: PG_TEXT },
  { name: "display_name", dataTypeID: PG_TEXT },
  { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
];

const THREAD_ROW: unknown[] = [
  "00000000-0000-0000-0000-000000000099",
  7,
  "Broken Link",
  "open",
  null,
  null,
  "Body text",
  "2026-05-01T00:00:00.000Z",
  "00000000-0000-0000-0000-000000000002",
  "alice",
  "Alice",
  null,
];

describe("/api/doco-preview decoding and canonical cache gating", () => {
  const rawPath = "guides/faq#install?v=1 100% c++";
  const expectedPathInSource = `docs/${rawPath}.md`;

  async function invokePreview(requestUrl: string): Promise<{
    status: number;
    cacheControl?: string;
    queriedPathParams: unknown[][];
  }> {
    const queriedPathParams: unknown[][] = [];
    let callCount = 0;
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        params?: unknown[];
      };
      if (callCount === 1) {
        return Promise.resolve(neonJson([PROJECT_ROW], PROJECT_FIELDS));
      }
      if (callCount === 2) {
        queriedPathParams.push(body.params ?? []);
        const matched = (body.params ?? []).includes(expectedPathInSource);
        return Promise.resolve(
          neonJson(
            matched
              ? [
                  [
                    "00000000-0000-0000-0000-000000000020",
                    expectedPathInSource,
                    null,
                    "00000000-0000-0000-0000-000000000030",
                  ],
                ]
              : [],
            DOCO_IDENTITY_FIELDS,
          ),
        );
      }
      return Promise.resolve(
        neonJson(
          [["FAQ", "Install help", "tools.docolin"]],
          [
            { name: "title", dataTypeID: PG_TEXT },
            { name: "description", dataTypeID: PG_TEXT },
            { name: "kind", dataTypeID: PG_TEXT },
          ],
        ),
      );
    };

    let cacheControl: string | undefined;
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    try {
      let status = 200;
      await runWithDb(handle.db, async () => {
        try {
          const res = await getDocoPreview({
            url: new URL(requestUrl),
            setHeaders: (headers: Record<string, string>) => {
              cacheControl = headers["cache-control"];
            },
          } as never);
          status = res.status;
        } catch (err) {
          status = (err as { status?: number }).status ?? 500;
        }
      });
      return { status, cacheControl, queriedPathParams };
    } finally {
      await handle.close();
    }
  }

  it("decodes special-character paths matching publicLatestUrls and caches only the canonical query", async () => {
    const previewPurgeUrl = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: rawPath,
    }).find((u) => u.includes("/api/doco-preview"));
    expect(previewPurgeUrl).toBeDefined();
    if (previewPurgeUrl === undefined) throw new Error("missing preview URL");

    // Canonical URL from publicLatestUrls (and popovers.ts) must resolve 200 and be publicly cached.
    const canonical = await invokePreview(previewPurgeUrl);
    expect(canonical.status).toBe(200);
    expect(canonical.cacheControl).toBe(
      "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800",
    );

    // Localized pathname alias (/fr/api/doco-preview) must stay private, no-store.
    const localizedPreview = await invokePreview(
      previewPurgeUrl.replace("/api/doco-preview", "/fr/api/doco-preview"),
    );
    expect(localizedPreview.status).toBe(200);
    expect(localizedPreview.cacheControl).toBe("private, no-store");

    // Extra query params or non-canonical single-encoded URL must stay private, no-store.
    const extraParam = await invokePreview(`${previewPurgeUrl}&utm=1`);
    expect(extraParam.status).toBe(200);
    expect(extraParam.cacheControl).toBe("private, no-store");

    // Single-encoded URL with a literal `%` rejects with 400.
    const singleEncodedWithPercent = await invokePreview(
      `https://docolin.com/api/doco-preview?url=${encodeURIComponent(`/docolin/docolin/${rawPath}`)}`,
    );
    expect(singleEncodedWithPercent.status).toBe(400);
    expect(singleEncodedWithPercent.cacheControl).toBeUndefined();

    // Malformed percent-encoding or encoded slash must reject with 400.
    const badPercent = await invokePreview(
      "https://docolin.com/api/doco-preview?url=%2Fdocolin%2Fdocolin%2Fbad%25ZZ",
    );
    expect(badPercent.status).toBe(400);

    const encodedSlash = await invokePreview(
      "https://docolin.com/api/doco-preview?url=%2Fdocolin%2Fdocolin%2Fa%252Fb",
    );
    expect(encodedSlash.status).toBe(400);
  });

  it("returns private, no-store for single-encoded spaces and trailing slashes on /api/doco-preview", async () => {
    const spacePath = "guides/my guide";
    const spaceSource = `docs/${spacePath}.md`;
    async function invokeSpacePreview(requestUrl: string): Promise<{
      status: number;
      cacheControl?: string;
    }> {
      let callCount = 0;
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        callCount += 1;
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          params?: unknown[];
        };
        if (callCount === 1) return Promise.resolve(neonJson([PROJECT_ROW], PROJECT_FIELDS));
        if (callCount === 2) {
          const matched = (body.params ?? []).includes(spaceSource);
          return Promise.resolve(
            neonJson(
              matched
                ? [
                    [
                      "00000000-0000-0000-0000-000000000020",
                      spaceSource,
                      null,
                      "00000000-0000-0000-0000-000000000030",
                    ],
                  ]
                : [],
              DOCO_IDENTITY_FIELDS,
            ),
          );
        }
        return Promise.resolve(
          neonJson(
            [["My Guide", "Overview", "tools.docolin"]],
            [
              { name: "title", dataTypeID: PG_TEXT },
              { name: "description", dataTypeID: PG_TEXT },
              { name: "kind", dataTypeID: PG_TEXT },
            ],
          ),
        );
      };
      let cacheControl: string | undefined;
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      try {
        let status = 200;
        await runWithDb(handle.db, async () => {
          const res = await getDocoPreview({
            url: new URL(requestUrl),
            setHeaders: (headers: Record<string, string>) => {
              cacheControl = headers["cache-control"];
            },
          } as never);
          status = res.status;
        });
        return { status, cacheControl };
      } finally {
        await handle.close();
      }
    }

    const canonicalUrl = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: spacePath,
    }).find((u) => u.includes("/api/doco-preview"));
    expect(canonicalUrl).toBeDefined();
    if (canonicalUrl === undefined) throw new Error("missing preview URL");

    const canonical = await invokeSpacePreview(canonicalUrl);
    expect(canonical.status).toBe(200);
    expect(canonical.cacheControl).toContain("public,");

    const singleEncoded = await invokeSpacePreview(
      `https://docolin.com/api/doco-preview?url=${encodeURIComponent(`/docolin/docolin/${spacePath}`)}`,
    );
    expect(singleEncoded.status).toBe(200);
    expect(singleEncoded.cacheControl).toBe("private, no-store");

    const trailingSlash = await invokeSpacePreview(
      "https://docolin.com/api/doco-preview?url=%2Fdocolin%2Fdocolin%2Fguides%2Fmy%2520guide%2F",
    );
    expect(trailingSlash.status).toBe(200);
    expect(trailingSlash.cacheControl).toBe("private, no-store");
  });
});

describe("discussion route cache-control gating", () => {
  async function invokeDiscussionListHtml(
    search: string,
    pathname = "/docolin/docolin/intro/discussions",
  ): Promise<string | undefined> {
    let callCount = 0;
    neonConfig.fetchFunction = () => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve(
          neonJson(
            [
              [
                ...PROJECT_ROW,
                "00000000-0000-0000-0000-000000000020",
                "docs/intro.md",
                null,
                "00000000-0000-0000-0000-000000000030",
              ],
            ],
            PROJECT_DOCO_FIELDS,
          ),
        );
      }
      if (callCount === 2) {
        return Promise.resolve(
          neonJson(
            [["Intro", "tools.docolin"]],
            [
              { name: "title", dataTypeID: PG_TEXT },
              { name: "kind", dataTypeID: PG_TEXT },
            ],
          ),
        );
      }
      return Promise.resolve(neonJson([], []));
    };

    let cacheControl: string | undefined;
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      await loadDiscussions({
        params: { org: "docolin", project: "docolin", path: "intro" },
        url: new URL(`https://docolin.com${pathname}${search}`),
        isDataRequest: false,
        setHeaders: (headers: Record<string, string>) => {
          cacheControl = headers["cache-control"];
        },
      } as never);
    });
    await handle.close();
    return cacheControl;
  }

  async function invokeDiscussionListRaw(
    search: string,
    pathname = "/raw/docolin/docolin/intro/discussions",
  ): Promise<string | undefined> {
    let callCount = 0;
    neonConfig.fetchFunction = () => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(neonJson([PROJECT_ROW], PROJECT_FIELDS));
      if (callCount === 2) {
        return Promise.resolve(
          neonJson(
            [
              [
                "00000000-0000-0000-0000-000000000020",
                "docs/intro.md",
                null,
                "00000000-0000-0000-0000-000000000030",
              ],
            ],
            DOCO_IDENTITY_FIELDS,
          ),
        );
      }
      if (callCount === 3) return Promise.resolve(neonJson([], []));
      return Promise.resolve(
        neonJson(
          [["Intro", "tools.docolin"]],
          [
            { name: "title", dataTypeID: PG_TEXT },
            { name: "kind", dataTypeID: PG_TEXT },
          ],
        ),
      );
    };

    let cacheControl: string | undefined;
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      await getRawDiscussions({
        params: { org: "docolin", project: "docolin", path: "intro" },
        url: new URL(`https://docolin.com${pathname}${search}`),
        setHeaders: (headers: Record<string, string>) => {
          cacheControl = headers["cache-control"];
        },
      } as never);
    });
    await handle.close();
    return cacheControl;
  }

  it("caches only canonical ?status queries and canonical pathnames on HTML and raw discussion lists", async () => {
    for (const q of ["", "?status=open", "?status=closed", "?status=all"]) {
      expect(await invokeDiscussionListHtml(q)).toContain("public,");
      expect(await invokeDiscussionListHtml(q, "/de/docolin/docolin/intro/discussions")).toContain(
        "public,",
      );
      expect(await invokeDiscussionListRaw(q)).toContain("public,");
    }
    for (const q of ["?", "?status=resolved", "?status=open&utm_source=x", "?utm_source=x"]) {
      expect(await invokeDiscussionListHtml(q)).toBe("private, no-store");
      expect(await invokeDiscussionListRaw(q)).toBe("private, no-store");
    }
    // Unpurged pathname aliases (/en/..., /fr/raw/..., non-canonical encodings) stay private, no-store.
    expect(await invokeDiscussionListHtml("", "/en/docolin/docolin/intro/discussions")).toBe(
      "private, no-store",
    );
    expect(await invokeDiscussionListHtml("", "/docolin/docolin/%69ntro/discussions")).toBe(
      "private, no-store",
    );
    expect(await invokeDiscussionListRaw("", "/fr/raw/docolin/docolin/intro/discussions")).toBe(
      "private, no-store",
    );
    expect(await invokeDiscussionListRaw("", "/raw/docolin/docolin/%69ntro/discussions")).toBe(
      "private, no-store",
    );
  });

  it("sets private, no-store on non-canonical raw thread aliases and HTML stale-slug 301 redirects", async () => {
    async function invokeRawThread(
      ref: string,
      search = "",
      pathname = `/raw/docolin/docolin/intro/discussions/${ref}`,
    ): Promise<string | undefined> {
      let callCount = 0;
      neonConfig.fetchFunction = () => {
        callCount += 1;
        if (callCount === 1) return Promise.resolve(neonJson([PROJECT_ROW], PROJECT_FIELDS));
        if (callCount === 2) {
          return Promise.resolve(
            neonJson(
              [
                [
                  "00000000-0000-0000-0000-000000000020",
                  "docs/intro.md",
                  null,
                  "00000000-0000-0000-0000-000000000030",
                ],
              ],
              DOCO_IDENTITY_FIELDS,
            ),
          );
        }
        if (callCount === 3) return Promise.resolve(neonJson([THREAD_ROW], THREAD_FIELDS));
        return Promise.resolve(neonJson([], []));
      };
      let cacheControl: string | undefined;
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      await runWithDb(handle.db, async () => {
        await getRawDiscussionThread({
          params: { org: "docolin", project: "docolin", path: "intro", ref },
          url: new URL(`https://docolin.com${pathname}${search}`),
          setHeaders: (headers: Record<string, string>) => {
            cacheControl = headers["cache-control"];
          },
        } as never);
      });
      await handle.close();
      return cacheControl;
    }

    expect(await invokeRawThread("7-broken-link")).toContain("public,");
    expect(await invokeRawThread("7")).toBe("private, no-store");
    expect(await invokeRawThread("7-old-title")).toBe("private, no-store");
    expect(await invokeRawThread("7-broken-link", "?")).toBe("private, no-store");
    expect(await invokeRawThread("7-broken-link", "?utm=1")).toBe("private, no-store");
    expect(
      await invokeRawThread(
        "7-broken-link",
        "",
        "/fr/raw/docolin/docolin/intro/discussions/7-broken-link",
      ),
    ).toBe("private, no-store");

    // Stale slug on HTML thread route redirects 301 with private, no-store so A -> B -> A cannot loop.
    async function invokeHtmlThread(
      ref: string,
      search = "",
      pathname = `/docolin/docolin/intro/discussions/${ref}`,
    ): Promise<{ status: number; cacheControl?: string }> {
      let callCount = 0;
      neonConfig.fetchFunction = () => {
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve(
            neonJson(
              [
                [
                  ...PROJECT_ROW,
                  "00000000-0000-0000-0000-000000000020",
                  "docs/intro.md",
                  null,
                  "00000000-0000-0000-0000-000000000030",
                ],
              ],
              PROJECT_DOCO_FIELDS,
            ),
          );
        }
        if (callCount === 2) return Promise.resolve(neonJson([THREAD_ROW], THREAD_FIELDS));
        if (callCount === 3) return Promise.resolve(neonJson([], []));
        if (callCount === 4) {
          return Promise.resolve(
            neonJson(
              [["Intro", "tools.docolin"]],
              [
                { name: "title", dataTypeID: PG_TEXT },
                { name: "kind", dataTypeID: PG_TEXT },
              ],
            ),
          );
        }
        return Promise.resolve(neonJson([], []));
      };
      let cacheControl: string | undefined;
      let status = 200;
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      await runWithDb(handle.db, async () => {
        try {
          await loadDiscussionThread({
            params: { org: "docolin", project: "docolin", path: "intro", ref },
            url: new URL(`https://docolin.com${pathname}${search}`),
            isDataRequest: false,
            setHeaders: (headers: Record<string, string>) => {
              cacheControl = headers["cache-control"];
            },
          } as never);
        } catch (err) {
          status = (err as { status?: number }).status ?? 500;
        }
      });
      await handle.close();
      return { status, cacheControl };
    }

    const staleRedirect = await invokeHtmlThread("7-old-title");
    expect(staleRedirect.status).toBe(301);
    expect(staleRedirect.cacheControl).toBe("private, no-store");

    const canonicalHtml = await invokeHtmlThread("7-broken-link");
    expect(canonicalHtml.status).toBe(200);
    expect(canonicalHtml.cacheControl).toContain("public,");

    const localizedDeHtml = await invokeHtmlThread(
      "7-broken-link",
      "",
      "/de/docolin/docolin/intro/discussions/7-broken-link",
    );
    expect(localizedDeHtml.status).toBe(200);
    expect(localizedDeHtml.cacheControl).toContain("public,");

    const explicitEnHtml = await invokeHtmlThread(
      "7-broken-link",
      "",
      "/en/docolin/docolin/intro/discussions/7-broken-link",
    );
    expect(explicitEnHtml.status).toBe(200);
    expect(explicitEnHtml.cacheControl).toBe("private, no-store");

    const bareQuestionHtml = await invokeHtmlThread("7-broken-link", "?");
    expect(bareQuestionHtml.status).toBe(200);
    expect(bareQuestionHtml.cacheControl).toBe("private, no-store");

    const queryHtml = await invokeHtmlThread("7-broken-link", "?utm=1");
    expect(queryHtml.status).toBe(200);
    expect(queryHtml.cacheControl).toBe("private, no-store");
  });

  it("gates /api/discussions/edits/[kind]/[id] public caching on canonical pathname, lowercase UUID, and no query", async () => {
    async function invokeEdits(
      id: string,
      search = "",
      pathname = `/api/discussions/edits/discussion/${id}`,
    ): Promise<string | undefined> {
      let callCount = 0;
      neonConfig.fetchFunction = () => {
        callCount += 1;
        // Single LEFT JOIN query: discussion exists and is visible, with zero edits.
        return Promise.resolve(
          neonJson(
            [[null, null, null, null, null, null]],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "prior_body_text", dataTypeID: PG_TEXT },
              { name: "edited_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "is_redacted", dataTypeID: PG_BOOL },
              { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
            ],
          ),
        );
      };
      let cacheControl: string | undefined;
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      await runWithDb(handle.db, async () => {
        await getDiscussionEdits({
          params: { kind: "discussion", id },
          url: new URL(`https://docolin.com${pathname}${search}`),
          setHeaders: (headers: Record<string, string>) => {
            cacheControl = headers["cache-control"];
          },
        } as never);
      });
      await handle.close();
      expect(callCount).toBe(1);
      return cacheControl;
    }

    const canonicalId = "00000000-0000-0000-0000-000000000099";
    expect(await invokeEdits(canonicalId)).toContain("public,");
    expect(await invokeEdits(canonicalId, "?")).toBe("private, no-store");
    expect(await invokeEdits(canonicalId, "?utm=1")).toBe("private, no-store");
    expect(
      await invokeEdits(canonicalId, "", `/de/api/discussions/edits/discussion/${canonicalId}`),
    ).toBe("private, no-store");
    expect(await invokeEdits("00000000-0000-0000-0000-00000000009A")).toBe("private, no-store");
    expect(await invokeEdits("00000000000000000000000000000099")).toBe("private, no-store");
  });

  it("returns editHistoryTarget from resolveTarget for parent posts, replies, and edit rows", async () => {
    const { resolveTarget } = await import("./moderation");

    // Parent discussion hide must purge /api/discussions/edits/discussion/{id}.
    neonConfig.fetchFunction = () =>
      Promise.resolve(
        neonJson(
          [
            [
              "00000000-0000-0000-0000-000000000099",
              "00000000-0000-0000-0000-000000000020",
              "1",
              "Hello",
              "00000000-0000-0000-0000-000000000002",
              null,
              null,
            ],
          ],
          [
            { name: "id", dataTypeID: PG_TEXT },
            { name: "doco_id", dataTypeID: PG_TEXT },
            { name: "number", dataTypeID: PG_INT4 },
            { name: "title", dataTypeID: PG_TEXT },
            { name: "created_by_user_id", dataTypeID: PG_TEXT },
            { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
          ],
        ),
      );
    const handleParentDisc = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const parentDisc = await runWithDb(handleParentDisc.db, () =>
      resolveTarget("discussion", "00000000-0000-0000-0000-000000000099"),
    );
    await handleParentDisc.close();
    expect(parentDisc?.isVisible).toBe(true);
    expect(parentDisc?.editHistoryTarget).toEqual({
      kind: "discussion",
      id: "00000000-0000-0000-0000-000000000099",
    });

    // Parent reply hide must purge /api/discussions/edits/reply/{id}.
    neonConfig.fetchFunction = () =>
      Promise.resolve(
        neonJson(
          [
            [
              "00000000-0000-0000-0000-000000000088",
              "00000000-0000-0000-0000-000000000020",
              "00000000-0000-0000-0000-000000000099",
              "1",
              "Hello",
              "00000000-0000-0000-0000-000000000002",
              null,
              null,
              null,
              null,
            ],
          ],
          [
            { name: "id", dataTypeID: PG_TEXT },
            { name: "doco_id", dataTypeID: PG_TEXT },
            { name: "discussion_id", dataTypeID: PG_TEXT },
            { name: "number", dataTypeID: PG_INT4 },
            { name: "title", dataTypeID: PG_TEXT },
            { name: "created_by_user_id", dataTypeID: PG_TEXT },
            { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
          ],
        ),
      );
    const handleParentReply = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const parentReply = await runWithDb(handleParentReply.db, () =>
      resolveTarget("discussion_reply", "00000000-0000-0000-0000-000000000088"),
    );
    await handleParentReply.close();
    expect(parentReply?.isVisible).toBe(true);
    expect(parentReply?.editHistoryTarget).toEqual({
      kind: "reply",
      id: "00000000-0000-0000-0000-000000000088",
    });

    neonConfig.fetchFunction = () =>
      Promise.resolve(
        neonJson(
          [
            [
              "00000000-0000-0000-0000-000000000111",
              "00000000-0000-0000-0000-000000000020",
              "1",
              "Hello",
              "00000000-0000-0000-0000-000000000002",
              "00000000-0000-0000-0000-000000000099",
              null,
              null,
              null,
              null,
            ],
          ],
          [
            { name: "id", dataTypeID: PG_TEXT },
            { name: "doco_id", dataTypeID: PG_TEXT },
            { name: "number", dataTypeID: PG_INT4 },
            { name: "title", dataTypeID: PG_TEXT },
            { name: "edited_by_user_id", dataTypeID: PG_TEXT },
            { name: "discussion_id", dataTypeID: PG_TEXT },
            { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
          ],
        ),
      );
    const handle1 = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const discEdit = await runWithDb(handle1.db, () =>
      resolveTarget("discussion_edit", "00000000-0000-0000-0000-000000000111"),
    );
    await handle1.close();
    expect(discEdit?.isVisible).toBe(true);
    expect(discEdit?.editHistoryTarget).toEqual({
      kind: "discussion",
      id: "00000000-0000-0000-0000-000000000099",
    });

    neonConfig.fetchFunction = () =>
      Promise.resolve(
        neonJson(
          [
            [
              "00000000-0000-0000-0000-000000000222",
              "00000000-0000-0000-0000-000000000020",
              "00000000-0000-0000-0000-000000000099",
              "1",
              "Hello",
              "00000000-0000-0000-0000-000000000002",
              "00000000-0000-0000-0000-000000000088",
              null,
              null,
              null,
              null,
              null,
              null,
            ],
          ],
          [
            { name: "id", dataTypeID: PG_TEXT },
            { name: "doco_id", dataTypeID: PG_TEXT },
            { name: "discussion_id", dataTypeID: PG_TEXT },
            { name: "number", dataTypeID: PG_INT4 },
            { name: "title", dataTypeID: PG_TEXT },
            { name: "edited_by_user_id", dataTypeID: PG_TEXT },
            { name: "discussion_reply_id", dataTypeID: PG_TEXT },
            { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
          ],
        ),
      );
    const handle2 = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const replyEdit = await runWithDb(handle2.db, () =>
      resolveTarget("discussion_reply_edit", "00000000-0000-0000-0000-000000000222"),
    );
    await handle2.close();
    expect(replyEdit?.isVisible).toBe(true);
    expect(replyEdit?.editHistoryTarget).toEqual({
      kind: "reply",
      id: "00000000-0000-0000-0000-000000000088",
    });
  });

  it("gates /og/doco/[org]/[project]/[...path] public caching on canonical pathname and empty query", async () => {
    async function invokeOgDoco(
      pathname: string,
      search = "",
    ): Promise<{ status: number; cacheControl: string | null }> {
      let callCount = 0;
      neonConfig.fetchFunction = () => {
        callCount += 1;
        if (callCount === 1) return Promise.resolve(neonJson([PROJECT_ROW], PROJECT_FIELDS));
        if (callCount === 2) {
          return Promise.resolve(
            neonJson(
              [
                [
                  "00000000-0000-0000-0000-000000000020",
                  "docs/intro.md",
                  null,
                  "00000000-0000-0000-0000-000000000030",
                ],
              ],
              DOCO_IDENTITY_FIELDS,
            ),
          );
        }
        return Promise.resolve(
          neonJson(
            [["Intro", "tools.docolin", "guide", "{}", "0.92", "[]"]],
            [
              { name: "title", dataTypeID: PG_TEXT },
              { name: "kind", dataTypeID: PG_TEXT },
              { name: "type", dataTypeID: PG_TEXT },
              { name: "applies_to", dataTypeID: PG_TEXT_ARRAY },
              { name: "verification_score", dataTypeID: PG_FLOAT8 },
              { name: "authors", dataTypeID: PG_JSONB },
            ],
          ),
        );
      };
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      try {
        const res = await runWithDb(handle.db, () =>
          getOgDoco({
            params: { org: "docolin", project: "docolin", path: "intro" },
            url: new URL(`https://docolin.com${pathname}${search}`),
          } as never),
        );
        return { status: res.status, cacheControl: res.headers.get("cache-control") };
      } finally {
        await handle.close();
      }
    }

    expect(await invokeOgDoco("/og/doco/docolin/docolin/intro")).toEqual({
      status: 200,
      cacheControl: "public, max-age=3600, s-maxage=2592000",
    });
    expect(await invokeOgDoco("/fr/og/doco/docolin/docolin/intro")).toEqual({
      status: 200,
      cacheControl: "private, no-store",
    });
    expect(await invokeOgDoco("/og/doco/docolin/docolin/%69ntro")).toEqual({
      status: 200,
      cacheControl: "private, no-store",
    });
    expect(await invokeOgDoco("/og/doco/docolin/docolin/intro", "?")).toEqual({
      status: 200,
      cacheControl: "private, no-store",
    });
    expect(await invokeOgDoco("/og/doco/docolin/docolin/intro", "?utm=1")).toEqual({
      status: 200,
      cacheControl: "private, no-store",
    });
  });

  it("publicly caches /api/doco-preview for doco paths containing apostrophes", async () => {
    const apostrophePath = "guides/pango's-guide";
    const apostropheSource = `docs/${apostrophePath}.md`;
    let callCount = 0;
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        params?: unknown[];
      };
      if (callCount === 1) return Promise.resolve(neonJson([PROJECT_ROW], PROJECT_FIELDS));
      if (callCount === 2) {
        const matched = (body.params ?? []).includes(apostropheSource);
        return Promise.resolve(
          neonJson(
            matched
              ? [
                  [
                    "00000000-0000-0000-0000-000000000020",
                    apostropheSource,
                    null,
                    "00000000-0000-0000-0000-000000000030",
                  ],
                ]
              : [],
            DOCO_IDENTITY_FIELDS,
          ),
        );
      }
      return Promise.resolve(
        neonJson(
          [["Pango's Guide", "Overview", "tools.docolin"]],
          [
            { name: "title", dataTypeID: PG_TEXT },
            { name: "description", dataTypeID: PG_TEXT },
            { name: "kind", dataTypeID: PG_TEXT },
          ],
        ),
      );
    };

    const previewUrl = publicLatestUrls({
      orgSlug: "docolin",
      projectSlug: "docolin",
      pathFromProjectRoot: apostrophePath,
    }).find((u) => u.includes("/api/doco-preview"));
    expect(previewUrl).toBeDefined();
    if (previewUrl === undefined) throw new Error("missing preview URL");

    let cacheControl: string | undefined;
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      const res = await getDocoPreview({
        url: new URL(previewUrl),
        setHeaders: (headers: Record<string, string>) => {
          cacheControl = headers["cache-control"];
        },
      } as never);
      expect(res.status).toBe(200);
    });
    await handle.close();
    expect(cacheControl).toContain("public,");
  });

  it("returns the canonical DB UUID from editReply even when given an uppercase UUID", async () => {
    const canonicalId = "00000000-0000-4000-8000-0000000000ab";
    const uppercaseId = "00000000-0000-4000-8000-0000000000AB";
    let selectCall = 0;
    const lockStrengths: string[] = [];
    const fakeTx = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => ({
              for: (strength: string) => {
                lockStrengths.push(strength);
                selectCall += 1;
                if (selectCall === 1) {
                  return Promise.resolve([{ id: "00000000-0000-4000-8000-000000000099" }]);
                }
                return Promise.resolve([
                  {
                    id: canonicalId,
                    createdByUserId: "user-1",
                    bodyText: "old",
                    bodyFormat: "markdown",
                  },
                ]);
              },
            }),
          }),
        }),
      }),
      insert: () => ({
        values: () => Promise.resolve(),
      }),
      update: () => ({
        set: () => ({
          where: () => Promise.resolve(),
        }),
      }),
    };
    const fakeDb = {
      transaction: <T>(fn: (tx: typeof fakeTx) => Promise<T>) => fn(fakeTx),
    };

    const res = await runWithDb(fakeDb as never, () =>
      editReply({
        discussionId: "00000000-0000-4000-8000-000000000099",
        replyId: uppercaseId,
        bodyText: "new",
        userId: "user-1",
      }),
    );
    expect(res).toEqual({ ok: true, id: canonicalId });
    expect(lockStrengths).toEqual(["no key update", "no key update"]);
  });
});

describe("project-root index bare URL resolution and cache gating", () => {
  const versionListFields: PgField[] = [
    { name: "version_number", dataTypeID: PG_INT4 },
    { name: "commit_sha", dataTypeID: PG_TEXT },
    { name: "version_tag", dataTypeID: PG_TEXT },
    { name: "published_at", dataTypeID: PG_TIMESTAMPTZ },
    { name: "verification_stamp_count", dataTypeID: PG_INT4 },
    { name: "verification_score", dataTypeID: PG_FLOAT8 },
  ];

  it("loads project-root index at bare /{org}/{project} and caches both bare and /index canonical data URLs", async () => {
    async function invokeIndexDoco(
      path: string,
      requestUrl: string,
    ): Promise<{
      cacheControl?: string;
      queriedParams: unknown[][];
      pathFromProjectRoot?: string;
    }> {
      let callCount = 0;
      const queriedParams: unknown[][] = [];
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        callCount += 1;
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          params?: unknown[];
        };
        if (callCount === 1) {
          queriedParams.push(body.params ?? []);
          return Promise.resolve(
            neonJson([makeDocoVersionRow({ pathInSource: "docs/index.md" })], DOCO_VERSION_FIELDS),
          );
        }
        return Promise.resolve(
          neonJson(
            [[1, "a".repeat(40), "v1.0", "2026-05-01T00:00:00.000Z", 3, 0.92]],
            versionListFields,
          ),
        );
      };

      let cacheControl: string | undefined;
      let pathFromProjectRoot: string | undefined;
      const pageUrl = new URL(requestUrl);
      pageUrl.pathname = pageUrl.pathname.replace(/\/__data\.json$/, "");
      pageUrl.search = "";

      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      await runWithDb(handle.db, async () => {
        const data = await loadDoco({
          params: { org: "docolin", project: "docolin", path },
          url: pageUrl,
          request: new Request(requestUrl),
          isDataRequest: true,
          setHeaders: (headers: Record<string, string>) => {
            cacheControl = headers["cache-control"];
          },
        } as never);
        pathFromProjectRoot = (data as { doco?: { pathFromProjectRoot?: string } }).doco
          ?.pathFromProjectRoot;
      });
      await handle.close();
      return { cacheControl, queriedParams, pathFromProjectRoot };
    }

    const bare = await invokeIndexDoco(
      "",
      "https://docolin.com/docolin/docolin/__data.json?x-sveltekit-invalidated=01",
    );
    expect(bare.pathFromProjectRoot).toBe("index");
    expect(bare.queriedParams[0]).toContain("index.md");
    expect(bare.queriedParams[0]).toContain("index.mdx");
    expect(bare.cacheControl).toBe(
      "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800",
    );

    const explicitIndex = await invokeIndexDoco(
      "index",
      "https://docolin.com/docolin/docolin/index/__data.json?x-sveltekit-invalidated=01",
    );
    expect(explicitIndex.pathFromProjectRoot).toBe("index");
    expect(explicitIndex.cacheControl).toBe(
      "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800",
    );

    const trailingSlash = await invokeIndexDoco(
      "",
      "https://docolin.com/docolin/docolin/__data.json?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01",
    );
    expect(trailingSlash.cacheControl).toBe("private, no-store");

    const extraQuery = await invokeIndexDoco(
      "",
      "https://docolin.com/docolin/docolin/__data.json?x-sveltekit-invalidated=01&utm=1",
    );
    expect(extraQuery.cacheControl).toBe("private, no-store");

    const encodedAlias = await invokeIndexDoco(
      "index",
      "https://docolin.com/docolin/docolin/%69ndex/__data.json?x-sveltekit-invalidated=01",
    );
    expect(encodedAlias.cacheControl).toBe("private, no-store");
  });

  it("serves raw project-root index at /raw/{org}/{project} with canonical frontmatter URLs and cache gating", async () => {
    async function invokeRawIndex(
      path: string,
      pathname: string,
      search = "",
    ): Promise<{ status: number; cacheControl?: string; body: string }> {
      let callCount = 0;
      neonConfig.fetchFunction = () => {
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve(
            neonJson([makeDocoVersionRow({ pathInSource: "docs/index.md" })], DOCO_VERSION_FIELDS),
          );
        }
        return Promise.resolve(neonJson([], []));
      };
      let cacheControl: string | undefined;
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      try {
        let status = 200;
        let body = "";
        await runWithDb(handle.db, async () => {
          const res = await getRawDoco({
            params: { org: "docolin", project: "docolin", path },
            url: new URL(`https://docolin.com${pathname}${search}`),
            setHeaders: (headers: Record<string, string>) => {
              cacheControl = headers["cache-control"];
            },
          } as never);
          status = res.status;
          body = await res.text();
        });
        return { status, cacheControl, body };
      } finally {
        await handle.close();
      }
    }

    const bare = await invokeRawIndex("", "/raw/docolin/docolin");
    expect(bare.status).toBe(200);
    expect(bare.cacheControl).toContain("public,");
    expect(bare.cacheControl).not.toContain("immutable");
    expect(bare.body).toContain("url: https://docolin.com/docolin/docolin\n");
    expect(bare.body).toContain("url: https://docolin.com/docolin/docolin/index/discussions\n");

    const explicit = await invokeRawIndex("index", "/raw/docolin/docolin/index");
    expect(explicit.status).toBe(200);
    expect(explicit.cacheControl).toContain("public,");

    const withQuery = await invokeRawIndex("", "/raw/docolin/docolin", "?utm=1");
    expect(withQuery.status).toBe(200);
    expect(withQuery.cacheControl).toBe("private, no-store");

    const localized = await invokeRawIndex("", "/de/raw/docolin/docolin");
    expect(localized.status).toBe(200);
    expect(localized.cacheControl).toBe("private, no-store");
  });

  it("resolves /api/doco-preview for bare /{org}/{project} with private, no-store while publicly caching /index", async () => {
    async function invokeIndexPreview(
      requestUrl: string,
    ): Promise<{ status: number; cacheControl?: string }> {
      let callCount = 0;
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        callCount += 1;
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          params?: unknown[];
        };
        if (callCount === 1) return Promise.resolve(neonJson([PROJECT_ROW], PROJECT_FIELDS));
        if (callCount === 2) {
          const matched = (body.params ?? []).includes("docs/index.md");
          return Promise.resolve(
            neonJson(
              matched
                ? [
                    [
                      "00000000-0000-0000-0000-000000000020",
                      "docs/index.md",
                      null,
                      "00000000-0000-0000-0000-000000000030",
                    ],
                  ]
                : [],
              DOCO_IDENTITY_FIELDS,
            ),
          );
        }
        return Promise.resolve(
          neonJson(
            [["Home", "Project index", "tools.docolin"]],
            [
              { name: "title", dataTypeID: PG_TEXT },
              { name: "description", dataTypeID: PG_TEXT },
              { name: "kind", dataTypeID: PG_TEXT },
            ],
          ),
        );
      };

      let cacheControl: string | undefined;
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      try {
        let status = 200;
        await runWithDb(handle.db, async () => {
          const res = await getDocoPreview({
            url: new URL(requestUrl),
            setHeaders: (headers: Record<string, string>) => {
              cacheControl = headers["cache-control"];
            },
          } as never);
          status = res.status;
        });
        return { status, cacheControl };
      } finally {
        await handle.close();
      }
    }

    const canonical = await invokeIndexPreview(
      "https://docolin.com/api/doco-preview?url=%2Fdocolin%2Fdocolin%2Findex",
    );
    expect(canonical.status).toBe(200);
    expect(canonical.cacheControl).toContain("public,");

    const bare = await invokeIndexPreview(
      "https://docolin.com/api/doco-preview?url=%2Fdocolin%2Fdocolin",
    );
    expect(bare.status).toBe(200);
    expect(bare.cacheControl).toBe("private, no-store");
  });

  it("renders /og/doco/{org}/{project} with private, no-store while publicly caching /og/doco/{org}/{project}/index", async () => {
    async function invokeOgIndex(
      path: string,
      pathname: string,
    ): Promise<{ status: number; cacheControl: string | null }> {
      let callCount = 0;
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        callCount += 1;
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          params?: unknown[];
        };
        if (callCount === 1) return Promise.resolve(neonJson([PROJECT_ROW], PROJECT_FIELDS));
        if (callCount === 2) {
          const matched = (body.params ?? []).includes("docs/index.md");
          return Promise.resolve(
            neonJson(
              matched
                ? [
                    [
                      "00000000-0000-0000-0000-000000000020",
                      "docs/index.md",
                      null,
                      "00000000-0000-0000-0000-000000000030",
                    ],
                  ]
                : [],
              DOCO_IDENTITY_FIELDS,
            ),
          );
        }
        return Promise.resolve(
          neonJson(
            [["Home", "tools.docolin", "guide", "{}", "0.92", "[]"]],
            [
              { name: "title", dataTypeID: PG_TEXT },
              { name: "kind", dataTypeID: PG_TEXT },
              { name: "type", dataTypeID: PG_TEXT },
              { name: "applies_to", dataTypeID: PG_TEXT_ARRAY },
              { name: "verification_score", dataTypeID: PG_FLOAT8 },
              { name: "authors", dataTypeID: PG_JSONB },
            ],
          ),
        );
      };

      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      try {
        const res = await runWithDb(handle.db, () =>
          getOgDoco({
            params: { org: "docolin", project: "docolin", path },
            url: new URL(`https://docolin.com${pathname}`),
          } as never),
        );
        return { status: res.status, cacheControl: res.headers.get("cache-control") };
      } finally {
        await handle.close();
      }
    }

    expect(await invokeOgIndex("index", "/og/doco/docolin/docolin/index")).toEqual({
      status: 200,
      cacheControl: "public, max-age=3600, s-maxage=2592000",
    });
    expect(await invokeOgIndex("", "/og/doco/docolin/docolin")).toEqual({
      status: 200,
      cacheControl: "private, no-store",
    });
  });

  it("resolves prev/next nav links targeting bare /{org}/{project} to an index.mdx doco", async () => {
    let callCount = 0;
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        query?: string;
        params?: unknown[];
      };
      if (callCount === 1) {
        return Promise.resolve(
          neonJson(
            [makeDocoVersionRow({ pathInSource: "docs/guide.mdx", prevLink: "/docolin/docolin" })],
            DOCO_VERSION_FIELDS,
          ),
        );
      }
      if (body.query?.includes("path_in_source")) {
        const matched = (body.params ?? []).includes("docs/index.mdx");
        return Promise.resolve(
          neonJson(matched ? [["Home", "tools.docolin", "docs/index.mdx"]] : [], [
            { name: "title", dataTypeID: PG_TEXT },
            { name: "kind", dataTypeID: PG_TEXT },
            { name: "path_in_source", dataTypeID: PG_TEXT },
          ]),
        );
      }
      return Promise.resolve(
        neonJson(
          [[1, "a".repeat(40), "v1.0", "2026-05-01T00:00:00.000Z", 3, 0.92]],
          versionListFields,
        ),
      );
    };

    let prevNav: unknown;
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      const data = await loadDoco({
        params: { org: "docolin", project: "docolin", path: "guide" },
        url: new URL("https://docolin.com/docolin/docolin/guide"),
        request: new Request("https://docolin.com/docolin/docolin/guide"),
        isDataRequest: false,
        setHeaders: (headers: Record<string, string>) => {
          void headers;
        },
      } as never);
      prevNav = (data as { doco?: { prevNav?: unknown } }).doco?.prevNav;
    });
    await handle.close();

    expect(prevNav).toEqual({
      kind: "resolved",
      title: "Home",
      kindPath: "tools/docolin",
      href: "/docolin/docolin",
    });
  });

  it("preserves fragments on resolved prev/next nav cards targeting bare or explicit index.mdx", async () => {
    let callCount = 0;
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        query?: string;
        params?: unknown[];
      };
      if (callCount === 1) {
        return Promise.resolve(
          neonJson(
            [
              makeDocoVersionRow({
                pathInSource: "docs/guide.mdx",
                prevLink: "/docolin/docolin/index#install",
                nextLink: "/docolin/docolin#setup",
              }),
            ],
            DOCO_VERSION_FIELDS,
          ),
        );
      }
      if (body.query?.includes("path_in_source")) {
        const matched = (body.params ?? []).includes("docs/index.mdx");
        return Promise.resolve(
          neonJson(matched ? [["Home", "tools.docolin", "docs/index.mdx"]] : [], [
            { name: "title", dataTypeID: PG_TEXT },
            { name: "kind", dataTypeID: PG_TEXT },
            { name: "path_in_source", dataTypeID: PG_TEXT },
          ]),
        );
      }
      return Promise.resolve(
        neonJson(
          [[1, "a".repeat(40), "v1.0", "2026-05-01T00:00:00.000Z", 3, 0.92]],
          versionListFields,
        ),
      );
    };

    let prevNav: unknown;
    let nextNav: unknown;
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      const data = await loadDoco({
        params: { org: "docolin", project: "docolin", path: "guide" },
        url: new URL("https://docolin.com/docolin/docolin/guide"),
        request: new Request("https://docolin.com/docolin/docolin/guide"),
        isDataRequest: false,
        setHeaders: (headers: Record<string, string>) => {
          void headers;
        },
      } as never);
      const doco = (data as { doco?: { prevNav?: unknown; nextNav?: unknown } }).doco;
      prevNav = doco?.prevNav;
      nextNav = doco?.nextNav;
    });
    await handle.close();

    expect(prevNav).toEqual({
      kind: "resolved",
      title: "Home",
      kindPath: "tools/docolin",
      href: "/docolin/docolin#install",
    });
    expect(nextNav).toEqual({
      kind: "resolved",
      title: "Home",
      kindPath: "tools/docolin",
      href: "/docolin/docolin#setup",
    });
  });

  it("gates latest HTML query strings and explicit /en/ localized data requests to private, no-store", async () => {
    async function invokeWithIncomingUrl(args: {
      path: string;
      incomingUrl: string;
      delocalizedRequestUrl: string;
      isDataRequest: boolean;
    }): Promise<string | undefined> {
      let callCount = 0;
      neonConfig.fetchFunction = () => {
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve(
            neonJson([makeDocoVersionRow({ pathInSource: "docs/index.md" })], DOCO_VERSION_FIELDS),
          );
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
          params: { org: "docolin", project: "docolin", path: args.path },
          url: new URL(args.incomingUrl),
          request: new Request(args.delocalizedRequestUrl),
          isDataRequest: args.isDataRequest,
          setHeaders: (headers: Record<string, string>) => {
            cacheControl = headers["cache-control"];
          },
        } as never);
      });
      await handle.close();
      return cacheControl;
    }

    // Canonical base-locale and non-base-locale HTML and data requests remain publicly cached.
    expect(
      await invokeWithIncomingUrl({
        path: "",
        incomingUrl: "https://docolin.com/docolin/docolin",
        delocalizedRequestUrl: "https://docolin.com/docolin/docolin",
        isDataRequest: false,
      }),
    ).toBe("public, max-age=0, s-maxage=86400, stale-while-revalidate=604800");

    expect(
      await invokeWithIncomingUrl({
        path: "",
        incomingUrl: "https://docolin.com/de/docolin/docolin",
        delocalizedRequestUrl: "https://docolin.com/docolin/docolin",
        isDataRequest: false,
      }),
    ).toBe("public, max-age=0, s-maxage=86400, stale-while-revalidate=604800");

    expect(
      await invokeWithIncomingUrl({
        path: "",
        incomingUrl: "https://docolin.com/de/docolin/docolin",
        delocalizedRequestUrl:
          "https://docolin.com/docolin/docolin/__data.json?x-sveltekit-invalidated=01",
        isDataRequest: true,
      }),
    ).toBe("public, max-age=0, s-maxage=86400, stale-while-revalidate=604800");

    // Non-canonical HTML query strings, bare ?, and explicit /en/ locale prefix stay private.
    expect(
      await invokeWithIncomingUrl({
        path: "",
        incomingUrl: "https://docolin.com/docolin/docolin?utm_source=example",
        delocalizedRequestUrl: "https://docolin.com/docolin/docolin?utm_source=example",
        isDataRequest: false,
      }),
    ).toBe("private, no-store");

    expect(
      await invokeWithIncomingUrl({
        path: "",
        incomingUrl: "https://docolin.com/docolin/docolin?",
        delocalizedRequestUrl: "https://docolin.com/docolin/docolin?",
        isDataRequest: false,
      }),
    ).toBe("private, no-store");

    expect(
      await invokeWithIncomingUrl({
        path: "",
        incomingUrl: "https://docolin.com/en/docolin/docolin",
        delocalizedRequestUrl: "https://docolin.com/docolin/docolin",
        isDataRequest: false,
      }),
    ).toBe("private, no-store");

    // Paraglide strips /en from request.url, so incoming url.pathname must reject /en/... data requests.
    expect(
      await invokeWithIncomingUrl({
        path: "",
        incomingUrl: "https://docolin.com/en/docolin/docolin",
        delocalizedRequestUrl:
          "https://docolin.com/docolin/docolin/__data.json?x-sveltekit-invalidated=01",
        isDataRequest: true,
      }),
    ).toBe("private, no-store");
  });
});
