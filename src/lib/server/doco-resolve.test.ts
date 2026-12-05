import { afterEach, describe, expect, it, mock } from "bun:test";
import { neonConfig } from "@neondatabase/serverless";
import { rebuildPathInSource, stripDocExtension } from "$lib/doco-urls";

void mock.module("$env/dynamic/private", () => ({ env: {} }));

const { createRequestDb, runWithDb } = await import("./db");
const {
  DOCO_CACHE_REVALIDATE,
  docoViewerCacheControl,
  isImmutableDocoVersion,
  resolveDocoIdentity,
  resolveProjectDoco,
  resolveProjectDocoVersion,
  subpathPrefixForPathMatch,
} = await import("./doco-resolve");

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const originalFetchFunction = neonConfig.fetchFunction as FetchFn | undefined;

afterEach(() => {
  neonConfig.fetchFunction = originalFetchFunction;
});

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
    return Promise.resolve(
      new Response(JSON.stringify({ fields: [], rows: [], rowCount: 0, command: "SELECT" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return { queries, stub };
}

describe("subpathPrefixForPathMatch", () => {
  it("matches rebuildPathInSource + stripDocExtension candidates for every subpath shape", () => {
    const subpaths: (string | null)[] = [
      null,
      "",
      "/",
      "docs",
      "docs/",
      "apps/docs",
      "apps/docs/",
      "docs//",
    ];
    const urlPaths = ["intro", "concepts/verification", "a/b/c", "README", "notes.md"];

    for (const subpath of subpaths) {
      for (const urlPath of urlPaths) {
        const prefix = subpathPrefixForPathMatch(subpath);
        const sqlCandidates = [`${prefix}${urlPath}.md`, `${prefix}${urlPath}.mdx`];

        const rebuilt = rebuildPathInSource(urlPath, subpath);
        const base = stripDocExtension(rebuilt);
        const legacyCandidates = [`${base}.md`, `${base}.mdx`];

        expect(sqlCandidates).toEqual(legacyCandidates);
      }
    }
  });
});

describe("deterministic doco identity resolution", () => {
  it("orders live docos before soft-deleted siblings and breaks .md/.mdx ties deterministically", async () => {
    const { queries, stub } = captureSql();
    neonConfig.fetchFunction = stub;

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      await resolveProjectDoco("docolin", "docolin", "intro");
      await resolveDocoIdentity("00000000-0000-0000-0000-000000000001", "docs/intro.md");
    });
    await handle.close();

    expect(queries.length).toBe(2);
    for (const { query } of queries) {
      expect(query.toLowerCase()).toContain('"docos"."path_in_source" is not null');
      expect(query.toLowerCase()).toContain('order by "docos"."deleted_at" is not null asc');
      expect(query.toLowerCase()).toContain('"docos"."path_in_source" asc');
    }
  });

  it("isolates one deterministic doco in a LIMIT 1 CTE before joining versions and checks ownership on latest", async () => {
    const { queries, stub } = captureSql();
    neonConfig.fetchFunction = stub;

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      await resolveProjectDocoVersion("docolin", "docolin", "intro", null);
      await resolveProjectDocoVersion("docolin", "docolin", "intro", { kind: "number", value: 1 });
      await resolveProjectDocoVersion("docolin", "docolin", "intro", {
        kind: "sha",
        value: "abcd123",
      });
      await resolveProjectDocoVersion("docolin", "docolin", "intro", {
        kind: "tag",
        value: "v1.0",
      });
    });
    await handle.close();

    expect(queries.length).toBe(4);

    const [latest, byNum, bySha, byTag] = queries;
    for (const { query } of queries) {
      const lower = query.toLowerCase();
      expect(lower).toContain('with "matched_doco" as (');
      expect(lower).toContain('"docos"."path_in_source" is not null');
      expect(lower).toContain('order by "docos"."deleted_at" is not null asc');
      expect(lower).toContain('"docos"."path_in_source" asc');
      // Unique CTE aliases so Postgres never sees duplicate or ambiguous column names.
      expect(lower).toContain('as "org_slug"');
      expect(lower).toContain('as "project_slug"');
      expect(lower).toContain('as "git_source_id"');
      expect(lower).toContain('as "matched_doco_id"');
      expect(lower).toContain('cast(count(*) over () as integer) as "matching_doco_count"');
      // Ownership check present on every join (latest and versioned) without colliding with versions.doco_id.
      expect(lower).toContain('"versions"."doco_id" = "matched_doco_id"');
    }

    // Latest joins on latest_published_version_id with limit 1 and no EXISTS subquery.
    expect(latest.query.toLowerCase()).toContain(
      '"versions"."id" = "matched_doco"."latest_published_version_id"',
    );
    expect(latest.query.toLowerCase()).not.toContain("exists (");
    expect(latest.params.at(-1)).toBe("1");

    // Explicit refs filter candidate docos to those owning a matching version BEFORE LIMIT 1,
    // so a historical ref unique to a lower-ranked .md/.mdx sibling still resolves.
    const versionedCases: [typeof byNum, string, string][] = [
      [byNum, '"versions"."version_number" = $5', "1"],
      [bySha, '"versions"."commit_sha" like $5', "abcd123%"],
      [byTag, '"versions"."version_tag" = $5', "v1.0"],
    ];
    for (const [captured, expectedPred, expectedParam] of versionedCases) {
      const lower = captured.query.toLowerCase();
      const cteEnd = lower.indexOf(") select ");
      expect(cteEnd).toBeGreaterThan(0);
      const cteSql = lower.slice(0, cteEnd);
      expect(cteSql).toContain(
        `exists (select 1 from "versions" where ("versions"."doco_id" = "docos"."id" and ${expectedPred}))`,
      );
      // CTE LIMIT 1 appears after the EXISTS predicate, outer LIMIT 2 at the end.
      expect(cteSql).toContain("limit $6");
      expect(captured.params[4]).toBe(expectedParam);
      expect(captured.params[5]).toBe("1");
      expect(captured.params[6]).toBe(expectedParam);
      expect(captured.params[7]).toBe("2");
    }
  });

  it("rejects out-of-range int4 version numbers without querying Postgres", async () => {
    const { queries, stub } = captureSql();
    neonConfig.fetchFunction = stub;

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      for (const bad of [0, -1, 1.5, 2_147_483_648, 9_999_999_999_999, Number.MAX_SAFE_INTEGER]) {
        const rows = await resolveProjectDocoVersion("missing", "proj", "intro", {
          kind: "number",
          value: bad,
        });
        expect(rows).toEqual([]);
      }
      expect(queries.length).toBe(0);

      // Boundary: max signed 32-bit int is still a valid Postgres integer parameter.
      await resolveProjectDocoVersion("docolin", "docolin", "intro", {
        kind: "number",
        value: 2_147_483_647,
      });
    });
    await handle.close();

    expect(queries.length).toBe(1);
    expect(queries[0].params[4]).toBe("2147483647");
  });
});

describe("isImmutableDocoVersion", () => {
  const fullSha = "a".repeat(40);

  it("is true only for a full 40-char commit SHA owned by a single doco row", () => {
    expect(isImmutableDocoVersion({ kind: "sha", value: fullSha }, 1)).toBe(true);
    expect(isImmutableDocoVersion({ kind: "sha", value: fullSha }, 0)).toBe(false);
    expect(isImmutableDocoVersion({ kind: "sha", value: fullSha }, 2)).toBe(false);
    expect(isImmutableDocoVersion({ kind: "sha", value: "a".repeat(39) }, 1)).toBe(false);
    expect(isImmutableDocoVersion({ kind: "number", value: 1 }, 1)).toBe(false);
    expect(isImmutableDocoVersion({ kind: "tag", value: "v1.0" }, 1)).toBe(false);
    expect(isImmutableDocoVersion(null, 1)).toBe(false);
  });
});

describe("docoViewerCacheControl", () => {
  const fullSha = "a".repeat(40);

  it("reserves immutable caching for full 40-char HTML commit SHAs and separates latest vs versioned __data.json TTLs", () => {
    // Latest canonical __data.json (actively purged on sync) gets 24h edge TTL, max-age=0, never immutable.
    const latestData = docoViewerCacheControl(null, true, 1, "?x-sveltekit-invalidated=01");
    expect(latestData).toBe(DOCO_CACHE_REVALIDATE);
    expect(latestData).toContain("max-age=0");
    expect(latestData).toContain("s-maxage=86400");
    expect(latestData).not.toContain("immutable");

    // Explicit versioned __data.json (not purged on sync) uses shorter 5-min edge TTL, never immutable.
    for (const ref of [
      { kind: "sha" as const, value: fullSha },
      { kind: "number" as const, value: 1 },
      { kind: "tag" as const, value: "v1.0" },
    ]) {
      const header = docoViewerCacheControl(ref, true, 1, "?x-sveltekit-invalidated=01");
      expect(header).toContain("max-age=0");
      expect(header).toContain("s-maxage=300");
      expect(header).not.toContain("s-maxage=86400");
      expect(header).not.toContain("immutable");
    }

    // Untracked __data.json variants (trailing slash, extra query params, bare __data.json) bypass shared cache.
    for (const badSearch of [
      "",
      "?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01",
      "?utm=1&x-sveltekit-invalidated=01",
    ]) {
      expect(docoViewerCacheControl(null, true, 1, badSearch)).toBe("private, no-store");
    }

    // Full 40-char git commit SHA matching a single doco pins one immutable revision.
    expect(docoViewerCacheControl({ kind: "sha", value: fullSha }, false, 1)).toContain(
      "immutable",
    );

    // When both .md and .mdx siblings own the same commit SHA, deleting one sibling
    // later would switch which file resolves, so do not grant immutable caching.
    for (const nonUniqueCount of [0, 2]) {
      const header = docoViewerCacheControl({ kind: "sha", value: fullSha }, false, nonUniqueCount);
      expect(header).toContain("max-age=0");
      expect(header).not.toContain("immutable");
    }

    // Latest, numeric refs, tags, and short SHA prefixes can change resolution
    // across .md/.mdx renames or new commits, so browsers must revalidate.
    for (const mutableRef of [
      null,
      { kind: "number" as const, value: 2 },
      { kind: "tag" as const, value: "v1.0" },
      { kind: "sha" as const, value: "abcd123" },
      { kind: "sha" as const, value: "a".repeat(39) },
    ]) {
      const header = docoViewerCacheControl(mutableRef, false, 1);
      expect(header).toContain("max-age=0");
      expect(header).not.toContain("immutable");
    }
  });
});
