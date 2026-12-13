import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

void mock.module("$env/dynamic/private", () => ({ env: {} }));

const { env } = await import("$lib/server/env");
const { purgeCacheEverything, purgeCacheUrls } = await import("./cache-purge");

const originalGlobalFetch = globalThis.fetch;
const originalConsoleError = console.error;
const mutableEnv = env as Record<string, string | undefined>;

let prevZoneId: string | undefined;
let prevPurgeToken: string | undefined;
let errorLogs: unknown[][] = [];

beforeEach(() => {
  prevZoneId = mutableEnv.CLOUDFLARE_ZONE_ID;
  prevPurgeToken = mutableEnv.CLOUDFLARE_CACHE_PURGE_TOKEN;
  mutableEnv.CLOUDFLARE_ZONE_ID = "zone-test";
  mutableEnv.CLOUDFLARE_CACHE_PURGE_TOKEN = "token-test";
  errorLogs = [];
  console.error = (...args: unknown[]) => {
    errorLogs.push(args);
  };
});

afterEach(() => {
  globalThis.fetch = originalGlobalFetch;
  console.error = originalConsoleError;
  if (prevZoneId === undefined) delete mutableEnv.CLOUDFLARE_ZONE_ID;
  else mutableEnv.CLOUDFLARE_ZONE_ID = prevZoneId;
  if (prevPurgeToken === undefined) delete mutableEnv.CLOUDFLARE_CACHE_PURGE_TOKEN;
  else mutableEnv.CLOUDFLARE_CACHE_PURGE_TOKEN = prevPurgeToken;
});

describe("purgeCacheUrls", () => {
  it("deduplicates URLs and chunks into 30-URL Cloudflare requests", async () => {
    const chunks: string[][] = [];
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        files: string[];
      };
      chunks.push(payload.files);
      return Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
    }) as unknown as typeof fetch;

    const urls: string[] = [];
    for (let i = 0; i < 35; i += 1) {
      urls.push(`https://docolin.com/docolin/docolin/page-${String(i)}`);
    }
    // Duplicate entries should collapse before chunking.
    urls.push(urls[0], urls[1], urls[2]);

    expect(await purgeCacheUrls(urls)).toBe(true);

    expect(chunks.length).toBe(2);
    expect(chunks[0].length).toBe(30);
    expect(chunks[1].length).toBe(5);
    expect(chunks.flat().length).toBe(35);
    expect(errorLogs.length).toBe(0);
  });

  it("swallows network failures so a flaky purge never crashes sync", async () => {
    globalThis.fetch = (() => Promise.reject(new Error("network down"))) as unknown as typeof fetch;
    expect(await purgeCacheUrls(["https://docolin.com/docolin/docolin/a"])).toBe(false);
    expect(errorLogs.length).toBe(1);
  });

  it("logs errors on non-2xx and success: false Cloudflare responses", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ success: false, errors: [{ message: "denied" }] }), {
          status: 200,
        }),
      )) as unknown as typeof fetch;
    expect(await purgeCacheUrls(["https://docolin.com/docolin/docolin/a"])).toBe(false);
    expect(errorLogs.length).toBe(1);

    errorLogs = [];
    globalThis.fetch = (() =>
      Promise.resolve(new Response("unauthorized", { status: 403 }))) as unknown as typeof fetch;
    expect(await purgeCacheUrls(["https://docolin.com/docolin/docolin/a"])).toBe(false);
    expect(errorLogs.length).toBe(1);
  });
});

describe("purgeCacheEverything", () => {
  it("returns true when Cloudflare returns 200 with success: true", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ success: true }), { status: 200 }),
      )) as unknown as typeof fetch;

    expect(await purgeCacheEverything()).toBe(true);
    expect(errorLogs.length).toBe(0);
  });

  it("returns false when Cloudflare returns HTTP 200 with success: false", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ success: false, errors: [{ message: "denied" }] }), {
          status: 200,
        }),
      )) as unknown as typeof fetch;

    expect(await purgeCacheEverything()).toBe(false);
    expect(errorLogs.length).toBe(1);
  });

  it("returns false when Cloudflare returns HTTP 200 with empty, non-JSON, or missing-success bodies", async () => {
    for (const body of ["", "<html>challenge</html>", "{}", JSON.stringify({ success: null })]) {
      errorLogs = [];
      globalThis.fetch = (() =>
        Promise.resolve(new Response(body, { status: 200 }))) as unknown as typeof fetch;

      expect(await purgeCacheEverything()).toBe(false);
      expect(errorLogs.length).toBe(1);
    }
  });

  it("returns false when Cloudflare returns a non-2xx status", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(new Response("unauthorized", { status: 403 }))) as unknown as typeof fetch;

    expect(await purgeCacheEverything()).toBe(false);
    expect(errorLogs.length).toBe(1);
  });
});

it("captures localized project, child, data and JSON keys before a cascade", async () => {
  const { statsUrls } = await import("./cache-purge");
  const rows = [
    {
      org: "acme",
      project: "repo",
      project_id: "p",
      doco_id: "d",
      path: "docs/index.md",
      subpath: "docs",
    },
  ];
  const guide = statsUrls([{ ...rows[0], path: "docs/guide.html.md" }], false);
  for (const prefix of ["", "/de", "/fr"]) {
    const url = "https://docolin.com" + prefix + "/stats/acme/repo/guide.html";
    expect(guide).toContain(url + "__data.json?x-sveltekit-invalidated=01");
    expect(guide).not.toContain(url + "/__data.json?x-sveltekit-invalidated=01");
  }
  const all = statsUrls(rows, true);
  expect(all).toContain(
    "https://docolin.com/de/stats/acme/repo/index/__data.json?x-sveltekit-invalidated=01",
  );
  expect(all).toContain("https://docolin.com/fr/stats/acme/repo");
  expect(all).toContain("https://docolin.com/api/stats/doco/d");
  expect(all).toContain("https://docolin.com/api/stats/project/p");
  expect(statsUrls(rows, false)).not.toContain("https://docolin.com/api/stats/project/p");
});
