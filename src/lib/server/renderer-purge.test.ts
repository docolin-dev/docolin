import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { neonConfig } from "@neondatabase/serverless";
import { RENDERER_VERSION } from "$lib/markdown/render";

void mock.module("$env/dynamic/private", () => ({ env: {} }));
void mock.module("$app/environment", () => ({
  browser: false,
  building: false,
  dev: false,
  version: "test-build-1",
}));

const { version: BUILD_VERSION } = await import("$app/environment");
const { env } = await import("$lib/server/env");
const { createRequestDb, runWithDb } = await import("./db");
const { currentCacheVersion, purgeOnRendererChange } = await import("./renderer-purge");

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const originalNeonFetch = neonConfig.fetchFunction as FetchFn | undefined;
const originalGlobalFetch = globalThis.fetch;

const mutableEnv = env as Record<string, string | undefined>;

let prevZoneId: string | undefined;
let prevPurgeToken: string | undefined;

beforeEach(() => {
  prevZoneId = mutableEnv.CLOUDFLARE_ZONE_ID;
  prevPurgeToken = mutableEnv.CLOUDFLARE_CACHE_PURGE_TOKEN;
  mutableEnv.CLOUDFLARE_ZONE_ID = "zone-123";
  mutableEnv.CLOUDFLARE_CACHE_PURGE_TOKEN = "tok-secret";
});

afterEach(() => {
  neonConfig.fetchFunction = originalNeonFetch;
  globalThis.fetch = originalGlobalFetch;
  if (prevZoneId === undefined) delete mutableEnv.CLOUDFLARE_ZONE_ID;
  else mutableEnv.CLOUDFLARE_ZONE_ID = prevZoneId;
  if (prevPurgeToken === undefined) delete mutableEnv.CLOUDFLARE_CACHE_PURGE_TOKEN;
  else mutableEnv.CLOUDFLARE_CACHE_PURGE_TOKEN = prevPurgeToken;
});

describe("purgeOnRendererChange", () => {
  it("purges the Cloudflare zone when build version changes even if RENDERER_VERSION is unchanged", async () => {
    expect(BUILD_VERSION.length).toBeGreaterThan(0);
    const expectedTarget = currentCacheVersion();
    expect(expectedTarget).toBe(`${RENDERER_VERSION}:${BUILD_VERSION}`);

    const sqlQueries: { query: string; params: unknown[] }[] = [];
    let callCount = 0;
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        query?: string;
        params?: unknown[];
      };
      if (body.query !== undefined) {
        sqlQueries.push({ query: body.query, params: body.params ?? [] });
      }
      callCount += 1;
      if (callCount === 1) {
        // Stored value has the same RENDERER_VERSION but an older build version.
        return Promise.resolve(
          new Response(
            JSON.stringify({
              fields: [{ name: "value", dataTypeID: 25 }],
              rows: [[`${RENDERER_VERSION}:prev-${BUILD_VERSION}`]],
              rowCount: 1,
              command: "SELECT",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ fields: [], rows: [], rowCount: 0, command: "INSERT" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };

    const purgeCalls: { url: string; body: string }[] = [];
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      purgeCalls.push({ url, body: typeof init?.body === "string" ? init.body : "" });
      return Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
    }) as unknown as typeof fetch;

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, () => purgeOnRendererChange());
    await handle.close();

    expect(purgeCalls.length).toBe(1);
    expect(purgeCalls[0].url).toContain("/zones/zone-123/purge_cache");
    expect(JSON.parse(purgeCalls[0].body)).toEqual({ purge_everything: true });
    expect(sqlQueries.length).toBe(2);
    expect(sqlQueries[1].params).toContain(expectedTarget);
  });

  it("is a single-SELECT no-op once the current renderer + build version is recorded", async () => {
    let sqlCount = 0;
    neonConfig.fetchFunction = () => {
      sqlCount += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            fields: [{ name: "value", dataTypeID: 25 }],
            rows: [[`${RENDERER_VERSION}:${BUILD_VERSION}`]],
            rowCount: 1,
            command: "SELECT",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };

    let purgeCount = 0;
    globalThis.fetch = (() => {
      purgeCount += 1;
      return Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
    }) as unknown as typeof fetch;

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, () => purgeOnRendererChange());
    await handle.close();

    expect(sqlCount).toBe(1);
    expect(purgeCount).toBe(0);
  });

  it("is a complete no-op in dev mode so local cron:sync never purges a Cloudflare zone", async () => {
    let sqlCount = 0;
    neonConfig.fetchFunction = () => {
      sqlCount += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            fields: [{ name: "value", dataTypeID: 25 }],
            rows: [],
            rowCount: 0,
            command: "SELECT",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };

    let purgeCount = 0;
    globalThis.fetch = (() => {
      purgeCount += 1;
      return Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
    }) as unknown as typeof fetch;

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, () => purgeOnRendererChange({ isDev: true }));
    await handle.close();

    expect(sqlCount).toBe(0);
    expect(purgeCount).toBe(0);
  });
});
