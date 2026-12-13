import { describe, expect, it, mock } from "bun:test";
import { deLocalizeUrl } from "$paraglide/runtime";

void mock.module("$app/navigation", () => ({
  preloadCode: (): Promise<void> => Promise.resolve(),
}));

const {
  classifyPrefetchHref,
  createDataPrefetchCache,
  isCanonicalDataRequestUrl,
  isPrivateShellPath,
  orderOutwardFromActive,
  orderTargetsFromScopes,
  parsePublicCacheTtlMs,
  selectContentRoot,
  setupPagePrefetcher,
  shouldSkipBackgroundPrefetch,
  svelteKitDataUrl,
} = await import("./prefetch");

const ORIGIN = "https://docolin.com";

function publicJsonResponse(
  body: string,
  cacheControl = "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800",
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": cacheControl,
      ...extraHeaders,
    },
  });
}

describe("parsePublicCacheTtlMs & isPrivateShellPath", () => {
  it("extracts s-maxage, subtracts Age, and caps retention at the tab TTL limit", () => {
    expect(
      parsePublicCacheTtlMs("public, max-age=0, s-maxage=86400, stale-while-revalidate=604800"),
    ).toBe(5 * 60 * 1000);
    expect(parsePublicCacheTtlMs("public, max-age=0, s-maxage=60")).toBe(60 * 1000);
    expect(parsePublicCacheTtlMs("public, max-age=45")).toBe(45 * 1000);
    expect(parsePublicCacheTtlMs("public, max-age=0, s-maxage=300", 5 * 60 * 1000, "295")).toBe(
      5 * 1000,
    );
    expect(parsePublicCacheTtlMs("public, max-age=0, s-maxage=300", 5 * 60 * 1000, "300")).toBe(0);
    expect(parsePublicCacheTtlMs("public, max-age=0, s-maxage=300", 5 * 60 * 1000, "450")).toBe(0);
  });

  it("rejects private, no-store, no-cache, missing public, and zero TTLs", () => {
    expect(parsePublicCacheTtlMs("private, no-store")).toBe(0);
    expect(parsePublicCacheTtlMs("public, private=Set-Cookie, s-maxage=300")).toBe(0);
    expect(parsePublicCacheTtlMs("public, no-store, s-maxage=300")).toBe(0);
    expect(parsePublicCacheTtlMs("public, no-cache, s-maxage=300")).toBe(0);
    expect(parsePublicCacheTtlMs("max-age=60, s-maxage=300")).toBe(0);
    expect(parsePublicCacheTtlMs("public, max-age=0, s-maxage=0")).toBe(0);
    expect(parsePublicCacheTtlMs(null)).toBe(0);
  });

  it("matches private app shells by whole path segment without blocking public org prefixes", () => {
    expect(isPrivateShellPath("/dashboard")).toBe(true);
    expect(isPrivateShellPath("/dashboard/account")).toBe(true);
    expect(isPrivateShellPath("/preview")).toBe(true);
    expect(isPrivateShellPath("/preview/123")).toBe(true);
    expect(isPrivateShellPath("/onboarding")).toBe(true);
    expect(isPrivateShellPath("/onboarding/step-2")).toBe(true);

    expect(isPrivateShellPath("/dashboard-tools")).toBe(false);
    expect(isPrivateShellPath("/dashboard-tools/cli/install")).toBe(false);
    expect(isPrivateShellPath("/preview-labs")).toBe(false);
    expect(isPrivateShellPath("/onboarding-guide/docs/start")).toBe(false);
  });
});

describe("svelteKitDataUrl & isCanonicalDataRequestUrl", () => {
  it("matches SvelteKit's add_data_suffix and invalidation params", () => {
    expect(svelteKitDataUrl(new URL(`${ORIGIN}/`))).toBe(
      `${ORIGIN}/__data.json?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01`,
    );
    expect(svelteKitDataUrl(new URL(`${ORIGIN}/de/`))).toBe(
      `${ORIGIN}/de/__data.json?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01`,
    );
    expect(svelteKitDataUrl(new URL(`${ORIGIN}/de`))).toBe(
      `${ORIGIN}/de/__data.json?x-sveltekit-invalidated=01`,
    );
    expect(svelteKitDataUrl(new URL(`${ORIGIN}/browse`))).toBe(
      `${ORIGIN}/browse/__data.json?x-sveltekit-invalidated=01`,
    );
    expect(svelteKitDataUrl(new URL(`${ORIGIN}/docolin/docolin/guide#section`))).toBe(
      `${ORIGIN}/docolin/docolin/guide/__data.json?x-sveltekit-invalidated=01`,
    );
    expect(svelteKitDataUrl(new URL(`${ORIGIN}/docolin/docolin/page.html`))).toBe(
      `${ORIGIN}/docolin/docolin/page.html__data.json?x-sveltekit-invalidated=01`,
    );
  });

  it("accepts only canonical same-origin __data.json URLs", () => {
    expect(
      isCanonicalDataRequestUrl(
        new URL(`${ORIGIN}/browse/__data.json?x-sveltekit-invalidated=01`),
        ORIGIN,
      ),
    ).toBe(true);
    expect(
      isCanonicalDataRequestUrl(
        new URL(`${ORIGIN}/__data.json?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01`),
        ORIGIN,
      ),
    ).toBe(true);
    expect(
      isCanonicalDataRequestUrl(
        new URL(`${ORIGIN}/docolin/docolin/page.html__data.json?x-sveltekit-invalidated=01`),
        ORIGIN,
      ),
    ).toBe(true);

    expect(
      isCanonicalDataRequestUrl(
        new URL(`${ORIGIN}/browse/__data.json?x-sveltekit-invalidated=01&foo=bar`),
        ORIGIN,
      ),
    ).toBe(false);
    expect(
      isCanonicalDataRequestUrl(
        new URL(`${ORIGIN}/dashboard/admin/__data.json?x-sveltekit-invalidated=011`),
        ORIGIN,
      ),
    ).toBe(false);
    expect(
      isCanonicalDataRequestUrl(
        new URL("https://evil.example/browse/__data.json?x-sveltekit-invalidated=01"),
        ORIGIN,
      ),
    ).toBe(false);
  });
});

describe("classifyPrefetchHref", () => {
  const current = new URL(`${ORIGIN}/docolin/docolin/tutorial/overview`);

  it("classifies public edge-cached routes (including Paraglide localized homes /de/ and /fr/) as data and static pages as code", () => {
    expect(classifyPrefetchHref("/browse", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/browse",
      dataUrl: `${ORIGIN}/browse/__data.json?x-sveltekit-invalidated=01`,
      routeFamily: "browse",
    });
    expect(classifyPrefetchHref("/", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/",
      dataUrl: `${ORIGIN}/__data.json?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01`,
      routeFamily: "home",
    });
    expect(classifyPrefetchHref("/de/", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/de/",
      dataUrl: `${ORIGIN}/de/__data.json?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01`,
      routeFamily: "home",
    });
    expect(classifyPrefetchHref("/fr/", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/fr/",
      dataUrl: `${ORIGIN}/fr/__data.json?x-sveltekit-trailing-slash=1&x-sveltekit-invalidated=01`,
      routeFamily: "home",
    });
    expect(classifyPrefetchHref("/de/tools/docolin", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/de/tools/docolin",
      dataUrl: `${ORIGIN}/de/tools/docolin/__data.json?x-sveltekit-invalidated=01`,
      routeFamily: "kind",
    });
    expect(classifyPrefetchHref("/docolin", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/docolin",
      dataUrl: `${ORIGIN}/docolin/__data.json?x-sveltekit-invalidated=01`,
      routeFamily: "profile",
    });
    expect(classifyPrefetchHref("/docolin/docolin", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/docolin/docolin",
      dataUrl: `${ORIGIN}/docolin/docolin/__data.json?x-sveltekit-invalidated=01`,
      routeFamily: "doco",
    });
    expect(classifyPrefetchHref("/de/docolin/docolin", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/de/docolin/docolin",
      dataUrl: `${ORIGIN}/de/docolin/docolin/__data.json?x-sveltekit-invalidated=01`,
      routeFamily: "doco",
    });
    expect(classifyPrefetchHref("/docolin/docolin/tutorial/next", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/docolin/docolin/tutorial/next",
      dataUrl: `${ORIGIN}/docolin/docolin/tutorial/next/__data.json?x-sveltekit-invalidated=01`,
      routeFamily: "doco",
    });
    expect(classifyPrefetchHref("/for-projects", current, deLocalizeUrl)).toEqual({
      kind: "code",
      pathname: "/for-projects",
      routeFamily: "static:/for-projects",
    });
    expect(classifyPrefetchHref("/for-projects/manual", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/for-projects/manual",
      dataUrl: `${ORIGIN}/for-projects/manual/__data.json?x-sveltekit-invalidated=01`,
      routeFamily: "doco",
    });
    expect(classifyPrefetchHref("/for-projects/manual/index", current, deLocalizeUrl)).toEqual({
      kind: "data",
      pathname: "/for-projects/manual/index",
      dataUrl: `${ORIGIN}/for-projects/manual/index/__data.json?x-sveltekit-invalidated=01`,
      routeFamily: "doco",
    });
  });

  it("skips current page (including /de vs /de/), private routes, percent-encoded discussions and @version refs, trailing slashes, and external URLs", () => {
    expect(classifyPrefetchHref("/de/", new URL(`${ORIGIN}/de`), deLocalizeUrl)).toBeNull();
    expect(classifyPrefetchHref("/de", new URL(`${ORIGIN}/de/`), deLocalizeUrl)).toBeNull();

    const skipped = [
      "",
      "#heading",
      "/docolin/docolin/tutorial/overview",
      "/docolin/docolin/tutorial/overview#heading",
      "/docolin/docolin/tutorial/overview/discussions",
      "/docolin/docolin/tutorial/overview/discussions/1-topic",
      "/docolin/docolin/tutorial/overview/%64iscussions",
      "/docolin/docolin/tutorial/overview@abcdef1",
      "/docolin/docolin/tutorial/overview%40abcdef1",
      "/docolin/docolin/tutorial/next/",
      "/docolin/docolin/",
      "/docolin/docolin@1",
      "/docolin/docolin/discussions",
      "/de/browse/",
      "/dashboard",
      "/dashboard/docolin",
      "/api/search",
      "/raw/docolin/docolin/tutorial/overview",
      "/signin",
      "/search",
      "/search?q=linux",
      "/browse?sort=newest",
      "/preview",
      "https://github.com/docolin-dev/docolin",
      "mailto:hi@docolin.com",
    ];
    for (const href of skipped) {
      expect(classifyPrefetchHref(href, current, deLocalizeUrl)).toBeNull();
    }
  });
});

describe("orderOutwardFromActive, selectContentRoot, and orderTargetsFromScopes", () => {
  it("interleaves immediate next and previous sidebar links outward from the active doco", () => {
    expect(orderOutwardFromActive(["a", "b", "c", "d", "e"], 2)).toEqual(["d", "b", "e", "a"]);
    expect(orderOutwardFromActive(["a", "b", "c"], 0)).toEqual(["b", "c"]);
    expect(orderOutwardFromActive(["a", "b", "c"], -1)).toEqual(["a", "b", "c"]);
  });

  it("prefers explicit content scope over main, and main over article so multi-card pages are not truncated", () => {
    const contentEl = { tag: "content-article" };
    const mainEl = { tag: "main" };
    const firstCardEl = { tag: "card-article" };

    expect(
      selectContentRoot((sel) => {
        if (sel === '[data-prefetch-scope="content"]') return contentEl;
        if (sel === "main") return mainEl;
        if (sel === "article") return firstCardEl;
        return null;
      }),
    ).toBe(contentEl);

    expect(
      selectContentRoot((sel) => {
        if (sel === "main") return mainEl;
        if (sel === "article") return firstCardEl;
        return null;
      }),
    ).toBe(mainEl);

    expect(selectContentRoot((sel) => (sel === "article" ? firstCardEl : null))).toBe(firstCardEl);
  });

  it("keeps pager, navbar, immediate sidebar neighbors, and in-viewport body links inside the 12-slot budget even with a 25-item sidebar", () => {
    const current = new URL(`${ORIGIN}/docolin/docolin/authoring/page-5`);
    const longSidebar = Array.from({ length: 25 }, (_, i) => ({
      href: `/docolin/docolin/authoring/page-${String(i)}`,
      ariaCurrent: i === 5 ? "page" : null,
    }));

    const targets = orderTargetsFromScopes(
      {
        pager: [{ href: "/docolin/docolin/authoring/page-6" }],
        navbar: [{ href: "/browse" }, { href: "/for-projects" }],
        sidebar: longSidebar,
        content: [
          { href: "/docolin/docolin/authoring/below-fold", inViewport: false },
          { href: "/docolin/docolin/guides/auto-sync", inViewport: true },
        ],
      },
      current,
      deLocalizeUrl,
    );

    const dataPaths = targets.filter((t) => t.kind === "data").map((t) => t.pathname);
    // Pager (page-6) -> navbar (/browse) -> 4 unique outward sidebar neighbors (page-4, page-7, page-3, page-8) -> in-viewport body link (auto-sync) -> remaining sidebar -> below-fold.
    expect(dataPaths.slice(0, 7)).toEqual([
      "/docolin/docolin/authoring/page-6",
      "/browse",
      "/docolin/docolin/authoring/page-4",
      "/docolin/docolin/authoring/page-7",
      "/docolin/docolin/authoring/page-3",
      "/docolin/docolin/authoring/page-8",
      "/docolin/docolin/guides/auto-sync",
    ]);
    expect(dataPaths.slice(0, 12)).toContain("/docolin/docolin/guides/auto-sync");
    expect(dataPaths[dataPaths.length - 1]).toBe("/docolin/docolin/authoring/below-fold");
  });
});

describe("shouldSkipBackgroundPrefetch", () => {
  it("skips when Data Saver or 2G is active", () => {
    expect(shouldSkipBackgroundPrefetch({ saveData: true, effectiveType: "4g" })).toBe(true);
    expect(shouldSkipBackgroundPrefetch({ saveData: false, effectiveType: "2g" })).toBe(true);
    expect(shouldSkipBackgroundPrefetch({ saveData: false, effectiveType: "slow-2g" })).toBe(true);
    expect(shouldSkipBackgroundPrefetch({ saveData: false, effectiveType: "4g" })).toBe(false);
    expect(shouldSkipBackgroundPrefetch(undefined)).toBe(false);
  });
});

describe("createDataPrefetchCache", () => {
  it("serves warmed responses from memory without a second network fetch, including #fragment clicks", async () => {
    let fetchCalls = 0;
    const baseFetch = (): Promise<Response> => {
      fetchCalls += 1;
      return Promise.resolve(publicJsonResponse('{"type":"data","nodes":[]}'));
    };

    const cache = createDataPrefetchCache({ baseFetch, origin: ORIGIN });
    const url = `${ORIGIN}/docolin/docolin/tutorial/next/__data.json?x-sveltekit-invalidated=01`;

    await cache.warm(url);
    expect(fetchCalls).toBe(1);
    expect(cache.size).toBe(1);

    await cache.warm(url);
    expect(fetchCalls).toBe(1);

    const r1 = await cache.fetch(`${url}#install`, {});
    const r2 = await cache.fetch(url, {});
    expect(fetchCalls).toBe(1);
    expect(await r1.text()).toBe('{"type":"data","nodes":[]}');
    expect(await r2.text()).toBe('{"type":"data","nodes":[]}');
  });

  it("deduplicates in-flight warm and wrappedFetch requests across cacheable, non-cacheable, and oversized responses", async () => {
    let fetchCalls = 0;
    let release!: (res: Response) => void;
    const baseFetch = (): Promise<Response> => {
      fetchCalls += 1;
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    };

    const cache = createDataPrefetchCache({ baseFetch, origin: ORIGIN, maxEntryChars: 32 });

    // 1. Cacheable warm joined by click
    const uCacheable = `${ORIGIN}/browse/__data.json?x-sveltekit-invalidated=01`;
    const w1 = cache.warm(uCacheable);
    const c1 = cache.fetch(uCacheable, {});
    expect(fetchCalls).toBe(1);
    release(publicJsonResponse('{"nodes":[1]}'));
    await w1;
    const r1 = await c1;
    expect(fetchCalls).toBe(1);
    expect(await r1.text()).toBe('{"nodes":[1]}');
    expect(cache.size).toBe(1);

    // 2. Non-cacheable warm shared with two waiting clicks
    const uPrivate = `${ORIGIN}/docolin/docolin/noncanonical/__data.json?x-sveltekit-invalidated=01`;
    const w2 = cache.warm(uPrivate);
    const c2a = cache.fetch(uPrivate, {});
    const c2b = cache.fetch(uPrivate, {});
    expect(fetchCalls).toBe(2);
    release(
      new Response('{"private":true}', {
        status: 200,
        headers: { "cache-control": "private, no-store" },
      }),
    );
    await w2;
    const [r2a, r2b] = await Promise.all([c2a, c2b]);
    expect(fetchCalls).toBe(2);
    expect(await r2a.text()).toBe('{"private":true}');
    expect(await r2b.text()).toBe('{"private":true}');

    // 3. Foreground wrappedFetch miss handing a non-cacheable response via res.clone() to a concurrent click
    const uFgPrivate = `${ORIGIN}/docolin/docolin/fg-private/__data.json?x-sveltekit-invalidated=01`;
    const fg1 = cache.fetch(uFgPrivate, {});
    const fg2 = cache.fetch(uFgPrivate, {});
    expect(fetchCalls).toBe(3);
    release(
      new Response('{"fg":"private"}', {
        status: 404,
        headers: { "cache-control": "private, no-store" },
      }),
    );
    const [rfg1, rfg2] = await Promise.all([fg1, fg2]);
    expect(fetchCalls).toBe(3);
    expect(rfg1.status).toBe(404);
    expect(rfg2.status).toBe(404);
    expect(await rfg1.text()).toBe('{"fg":"private"}');
    expect(await rfg2.text()).toBe('{"fg":"private"}');

    // 4. Oversized (>maxEntryChars) warm shared with waiting click without storing in LRU
    const uBig = `${ORIGIN}/docolin/docolin/huge/__data.json?x-sveltekit-invalidated=01`;
    const bigBody = "x".repeat(64);
    const w3 = cache.warm(uBig);
    const c3 = cache.fetch(uBig, {});
    expect(fetchCalls).toBe(4);
    release(publicJsonResponse(bigBody));
    await w3;
    const r3 = await c3;
    expect(fetchCalls).toBe(4);
    expect(await r3.text()).toBe(bigBody);
    expect(cache.has(uBig)).toBe(false);
    expect(cache.shouldSkipWarm(uBig)).toBe(true);
  });

  it("cancels oversized warm streams early, honors response TTL for oversized skip, and skips cloning on subsequent foreground misses", async () => {
    let clock = 1_000;
    let pullsOnContentLength = 0;
    let pullsOnChunked = 0;
    let cancelledChunked = false;
    let fetchCalls = 0;

    const encoder = new TextEncoder();
    const baseFetch = (input: string | URL | Request): Promise<Response> => {
      fetchCalls += 1;
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

      if (urlStr.includes("/cl-big/")) {
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pullsOnContentLength += 1;
              controller.enqueue(encoder.encode("a".repeat(64)));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: {
              "cache-control": "public, max-age=0, s-maxage=180",
              "content-length": "64",
            },
          }),
        );
      }

      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pullsOnChunked += 1;
          if (pullsOnChunked <= 10) {
            controller.enqueue(encoder.encode("b".repeat(20)));
          } else {
            controller.close();
          }
        },
        cancel() {
          cancelledChunked = true;
        },
      });
      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { "cache-control": "public, max-age=0, s-maxage=240" },
        }),
      );
    };

    const cache = createDataPrefetchCache({
      baseFetch,
      origin: ORIGIN,
      now: () => clock,
      maxEntryChars: 32,
      negativeTtlMs: 30_000,
    });

    // 1. content-length > maxEntryChars cancels unread stream immediately and skips for response ttlMs (180s), not 30s.
    const uClBig = `${ORIGIN}/docolin/docolin/cl-big/__data.json?x-sveltekit-invalidated=01`;
    await cache.warm(uClBig);
    expect(pullsOnContentLength).toBe(0);
    expect(cache.shouldSkipWarm(uClBig)).toBe(true);
    clock += 100_000;
    expect(cache.shouldSkipWarm(uClBig)).toBe(true);
    clock += 85_000;
    expect(cache.shouldSkipWarm(uClBig)).toBe(false);

    // 2. Chunked stream with no content-length stops reading as soon as 32 chars is exceeded (2 chunks of 20 = 40 > 32, NOT all 10 chunks).
    const uChunked = `${ORIGIN}/docolin/docolin/chunked-big/__data.json?x-sveltekit-invalidated=01`;
    await cache.warm(uChunked);
    expect(cancelledChunked).toBe(true);
    expect(pullsOnChunked).toBeLessThanOrEqual(3);
    expect(cache.shouldSkipWarm(uChunked)).toBe(true);

    // 3. Subsequent foreground fetch on known-oversized URL skips cloning/buffering (reads only once for caller).
    pullsOnChunked = 0;
    const fgRes = await cache.fetch(uChunked, {});
    expect(fetchCalls).toBe(3);
    const fgText = await fgRes.text();
    expect(fgText.length).toBe(200);
    expect(pullsOnChunked).toBe(11);
  });

  it("handles errored ReadableStream cancellation without emitting unhandled rejections", async () => {
    let unhandled = false;
    const onUnhandled = (): void => {
      unhandled = true;
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const cache = createDataPrefetchCache({
        baseFetch: () => {
          const erroredStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new Error("connection reset"));
            },
          });
          return Promise.resolve(
            new Response(erroredStream, {
              status: 500,
              headers: { "cache-control": "private, no-store" },
            }),
          );
        },
        origin: ORIGIN,
      });

      await cache.warm(`${ORIGIN}/docolin/docolin/errored/__data.json?x-sveltekit-invalidated=01`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toBe(false);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("negatively caches non-cacheable warm URLs while allowing recovered 200 responses to cache on click", async () => {
    let clock = 1_000;
    let calls = 0;
    const baseFetch = (): Promise<Response> => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(
          new Response("not found", {
            status: 404,
            headers: { "cache-control": "private, no-store" },
          }),
        );
      }
      return Promise.resolve(publicJsonResponse('{"recovered":true}'));
    };

    const cache = createDataPrefetchCache({
      baseFetch,
      origin: ORIGIN,
      now: () => clock,
      negativeTtlMs: 30_000,
    });
    const url = `${ORIGIN}/docolin/docolin/broken/__data.json?x-sveltekit-invalidated=01`;

    await cache.warm(url);
    expect(calls).toBe(1);
    expect(cache.shouldSkipWarm(url)).toBe(true);

    // Repeated background warms within negative TTL are skipped.
    await cache.warm(url);
    expect(calls).toBe(1);

    // Foreground click fetches fresh; since server recovered with a 200 public response, it caches!
    const clickRes = await cache.fetch(url, {});
    expect(calls).toBe(2);
    expect(await clickRes.text()).toBe('{"recovered":true}');
    // Wait a microtask for background clone capture to finish.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(cache.has(url)).toBe(true);

    clock += 1_000;
    const cachedHit = await cache.fetch(url, {});
    expect(calls).toBe(2);
    expect(await cachedHit.text()).toBe('{"recovered":true}');
  });

  it("anchors expiresAt at header receipt so slow body reads never cache already-expired responses", async () => {
    let clock = 1_000;
    const encoder = new TextEncoder();
    const baseFetch = (): Promise<Response> => {
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            // Simulate body taking 5 seconds after headers arrived while Age=9 of s-maxage=10 left only 1s.
            clock += 5_000;
            controller.enqueue(encoder.encode('{"slow":true}'));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: {
            "cache-control": "public, max-age=0, s-maxage=10",
            age: "9",
          },
        }),
      );
    };

    const cache = createDataPrefetchCache({ baseFetch, origin: ORIGIN, now: () => clock });
    const url = `${ORIGIN}/docolin/docolin/slow/__data.json?x-sveltekit-invalidated=01`;

    await cache.warm(url);
    expect(cache.has(url)).toBe(false);
    expect(cache.size).toBe(0);
  });

  it("drops inFlight before awaiting teed oversized-clone cancellation so late callers never stall", async () => {
    const encoder = new TextEncoder();
    let calls = 0;
    let firstController!: ReadableStreamDefaultController<Uint8Array>;

    const baseFetch = (): Promise<Response> => {
      calls += 1;
      if (calls === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            firstController = controller;
            controller.enqueue(encoder.encode("x".repeat(64)));
          },
        });
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { "cache-control": "public, max-age=0, s-maxage=120" },
          }),
        );
      }
      return Promise.resolve(publicJsonResponse('{"second":true}'));
    };

    const cache = createDataPrefetchCache({ baseFetch, origin: ORIGIN, maxEntryChars: 32 });
    const url = `${ORIGIN}/docolin/docolin/oversized-held/__data.json?x-sveltekit-invalidated=01`;

    // Caller #1 receives response #1 but has NOT drained its body yet.
    const firstRes = await cache.fetch(url, {});
    // Let the background clone reader consume the first 64-char chunk and abort.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(calls).toBe(1);
    expect(cache.has(url)).toBe(false);
    expect(cache.shouldSkipWarm(url)).toBe(true);

    // Caller #2 arrives while caller #1's stream is still open: must immediately start
    // fetch #2 and resolve without waiting for caller #1's body to close.
    const secondRes = await cache.fetch(url, {});
    expect(calls).toBe(2);
    expect(await secondRes.text()).toBe('{"second":true}');

    // Cleanly finish caller #1's stream.
    firstController.close();
    expect((await firstRes.text()).length).toBe(64);
  });

  it("uses remaining header-receipt TTL for post-body oversized skip markers", async () => {
    let clock = 1_000;
    const encoder = new TextEncoder();
    const baseFetch = (): Promise<Response> => {
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            // Stream takes 5s after headers when only 1s of freshness remained.
            clock += 5_000;
            controller.enqueue(encoder.encode("y".repeat(64)));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: {
            "cache-control": "public, max-age=0, s-maxage=10",
            age: "9",
          },
        }),
      );
    };

    const cache = createDataPrefetchCache({
      baseFetch,
      origin: ORIGIN,
      now: () => clock,
      maxEntryChars: 32,
    });
    const url = `${ORIGIN}/docolin/docolin/slow-oversized/__data.json?x-sveltekit-invalidated=01`;

    await cache.warm(url);
    expect(cache.has(url)).toBe(false);
    expect(cache.shouldSkipWarm(url)).toBe(false);
  });

  it("aborts unjoined stalled background warms on warmTimeoutMs but lets joined clicks finish", async () => {
    let calls = 0;
    let abortedCount = 0;
    let releaseJoined!: (res: Response) => void;

    const baseFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return new Promise<Response>((resolve, reject) => {
        if (url.includes("/joined/")) {
          releaseJoined = resolve;
        }
        init?.signal?.addEventListener("abort", () => {
          abortedCount += 1;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    };

    const cache = createDataPrefetchCache({
      baseFetch,
      origin: ORIGIN,
      warmTimeoutMs: 20,
    });
    const hungUrl = `${ORIGIN}/docolin/docolin/hung/__data.json?x-sveltekit-invalidated=01`;
    const joinedUrl = `${ORIGIN}/docolin/docolin/joined/__data.json?x-sveltekit-invalidated=01`;

    // Unjoined warm times out and clears inFlight.
    await cache.warm(hungUrl);
    expect(abortedCount).toBe(1);
    expect(cache.has(hungUrl)).toBe(false);

    // Joined warm must NOT abort at warmTimeoutMs so foreground clicks never restart.
    const warmPromise = cache.warm(joinedUrl);
    const clickPromise = cache.fetch(joinedUrl, {});
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(abortedCount).toBe(1);
    expect(calls).toBe(2);

    releaseJoined(publicJsonResponse('{"slowButJoined":true}'));
    const [clickRes] = await Promise.all([clickPromise, warmPromise]);
    expect(calls).toBe(2);
    expect(await clickRes.text()).toBe('{"slowButJoined":true}');
  });

  it("isolates same-origin mutations, deduplicates invalidated waiters onto newer post-mutation GETs, and cancels stale handoffs cleanly", async () => {
    let fetchCalls = 0;
    let releasePreWriteGet!: (res: Response) => void;
    let releasePost!: (res: Response) => void;
    let releasePostWriteGet!: (res: Response) => void;
    let staleBodyCancelled = false;

    const baseFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchCalls += 1;
      const callNum = fetchCalls;
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

      if (method === "POST" && urlStr.startsWith(`${ORIGIN}/api/mutate`)) {
        return new Promise<Response>((resolve) => {
          releasePost = resolve;
        });
      }
      if (urlStr.includes("/stale-target/") && callNum === 2) {
        return new Promise<Response>((resolve) => {
          releasePreWriteGet = resolve;
        });
      }
      if (urlStr.includes("/stale-target/") && callNum === 4) {
        return new Promise<Response>((resolve) => {
          releasePostWriteGet = resolve;
        });
      }
      return Promise.resolve(publicJsonResponse(`{"call":${String(callNum)}}`));
    };

    const cache = createDataPrefetchCache({ baseFetch, origin: ORIGIN });
    const uKeep = `${ORIGIN}/browse/__data.json?x-sveltekit-invalidated=01`;
    const uStale = `${ORIGIN}/docolin/docolin/stale-target/__data.json?x-sveltekit-invalidated=01`;

    await cache.warm(uKeep);
    expect(cache.size).toBe(1);

    // Cross-origin Plausible POST and same-origin HEAD/OPTIONS must NOT wipe the cache.
    await cache.fetch("https://analytics.oseifert.ch/api/event", { method: "POST" });
    await cache.fetch(`${ORIGIN}/browse`, { method: "HEAD" });
    await cache.fetch(`${ORIGIN}/browse`, { method: "OPTIONS" });
    expect(cache.size).toBe(1);

    // Start a warm + foreground waiter before a same-origin POST.
    fetchCalls = 1;
    const preWriteWarm = cache.warm(uStale); // call #2
    const invalidatedWaiter = cache.fetch(uStale, {}); // joins call #2
    expect(fetchCalls).toBe(2);

    const postPromise = cache.fetch(`${ORIGIN}/api/mutate`, { method: "POST" }); // call #3
    releasePost(new Response("ok", { status: 200 }));
    await postPromise;

    // Start a fresh post-mutation GET (call #4) BEFORE releasing the stale pre-mutation warm.
    const freshPostWriteGet = cache.fetch(uStale, {}); // call #4
    expect(fetchCalls).toBe(4);

    // Release the old pre-mutation warm with a non-cacheable stream: stale waiter must cancel it
    // and join call #4 instead of starting a 5th request!
    const staleStream = new ReadableStream<Uint8Array>({
      cancel() {
        staleBodyCancelled = true;
      },
    });
    releasePreWriteGet(
      new Response(staleStream, {
        status: 200,
        headers: { "cache-control": "private, no-store" },
      }),
    );
    await preWriteWarm;

    // Release call #4: BOTH freshPostWriteGet and invalidatedWaiter receive call #4!
    releasePostWriteGet(publicJsonResponse('{"fresh":4}'));
    const [rFresh, rRecovered] = await Promise.all([freshPostWriteGet, invalidatedWaiter]);
    expect(fetchCalls).toBe(4);
    expect(staleBodyCancelled).toBe(true);
    expect(await rFresh.text()).toBe('{"fresh":4}');
    expect(await rRecovered.text()).toBe('{"fresh":4}');

    // Passing a GET Request with `{ method: "POST" }` override must also clear same-origin cache.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(cache.size).toBe(1);
    await cache.fetch(new Request(`${ORIGIN}/api/stamps`, { method: "GET" }), { method: "POST" });
    expect(cache.size).toBe(0);
  });

  it("respects Age header, TTL expiry, LRU eviction, relative base URLs, and bypasses strict custom Fetch options", async () => {
    let clock = 1_000;
    let fetchCalls = 0;
    const baseFetch = (input: string | URL | Request): Promise<Response> => {
      fetchCalls += 1;
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return Promise.resolve(
        publicJsonResponse(
          `{"url":${JSON.stringify(urlStr)},"call":${String(fetchCalls)}}`,
          "public, max-age=0, s-maxage=10",
          { age: "4" },
        ),
      );
    };

    const cache = createDataPrefetchCache({
      baseFetch,
      origin: ORIGIN,
      getBaseUrl: () => `${ORIGIN}/docolin/docolin/current`,
      now: () => clock,
      maxEntries: 2,
    });

    const u1 = `${ORIGIN}/docolin/docolin/a/__data.json?x-sveltekit-invalidated=01`;
    const u2 = `${ORIGIN}/docolin/docolin/b/__data.json?x-sveltekit-invalidated=01`;
    const u3 = `${ORIGIN}/docolin/docolin/c/__data.json?x-sveltekit-invalidated=01`;

    await cache.warm(u1);
    await cache.warm(u2);
    // Relative path resolves against `getBaseUrl()` (`/docolin/docolin/current`), hitting `u1`.
    const relRes = await cache.fetch("a/__data.json?x-sveltekit-invalidated=01", {});
    expect(fetchCalls).toBe(2);
    expect(await relRes.text()).toContain("/docolin/docolin/a/");

    // Custom Fetch options must all bypass cache.
    const controller = new AbortController();
    await cache.fetch(u1, { signal: controller.signal });
    await cache.fetch(u1, { credentials: "omit" });
    await cache.fetch(u1, { integrity: "sha256-abc" });
    await cache.fetch(u1, { redirect: "error" });
    await cache.fetch(u1, { cache: "only-if-cached" });
    await cache.fetch(u1, { keepalive: true });
    await cache.fetch(u1, { referrer: "no-referrer" });
    expect(fetchCalls).toBe(9);

    // LRU eviction: u1 was touched after u2, so adding u3 evicts u2.
    await cache.warm(u3);
    expect(cache.size).toBe(2);
    expect(cache.has(u1)).toBe(true);
    expect(cache.has(u2)).toBe(false);
    expect(cache.has(u3)).toBe(true);

    // s-maxage=10 minus Age=4 => 6s effective TTL.
    clock += 5_500;
    expect(cache.has(u1)).toBe(true);
    clock += 1_000;
    expect(cache.has(u1)).toBe(false);
    expect(cache.has(u3)).toBe(false);
  });
});

describe("setupPagePrefetcher lifecycle & shared concurrency cap", () => {
  it("retries on visibilitychange when opened hidden and caps background warm concurrency at 2 across rapid navigations", async () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevNavigator = globalThis.navigator;

    let visibilityState: "hidden" | "visible" = "hidden";
    let currentHref = `${ORIGIN}/docolin/docolin/page-0`;
    let pageLinks = ["/docolin/docolin/a1", "/docolin/docolin/a2", "/docolin/docolin/a3"];
    const listeners = new Map<string, Set<() => void>>();

    let inFlightCount = 0;
    let maxConcurrent = 0;
    const fetchedUrls: string[] = [];
    const pendingResolvers: (() => void)[] = [];

    const fakeFetch = ((input: RequestInfo | URL): Promise<Response> => {
      fetchedUrls.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      inFlightCount += 1;
      if (inFlightCount > maxConcurrent) maxConcurrent = inFlightCount;
      return new Promise<Response>((resolve) => {
        pendingResolvers.push(() => {
          inFlightCount -= 1;
          resolve(publicJsonResponse('{"ok":true}'));
        });
      });
    }) as typeof window.fetch;

    function makeAnchor(href: string): {
      getAttribute: (name: string) => string | null;
      hasAttribute: () => boolean;
      closest: () => null;
      getBoundingClientRect: () => DOMRect;
    } {
      return {
        getAttribute: (name: string): string | null => (name === "href" ? href : null),
        hasAttribute: (): boolean => false,
        closest: (): null => null,
        getBoundingClientRect: (): DOMRect =>
          ({ width: 100, height: 24, top: 0, bottom: 24, left: 0, right: 100 }) as DOMRect,
      };
    }

    const fakeWindow = {
      fetch: fakeFetch,
      location: {
        origin: ORIGIN,
        get href(): string {
          return currentHref;
        },
      },
      innerHeight: 900,
      requestIdleCallback: (cb: () => void): number => {
        cb();
        return 1;
      },
      cancelIdleCallback: (): void => undefined,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };

    const fakeDocument = {
      get visibilityState(): "hidden" | "visible" {
        return visibilityState;
      },
      querySelectorAll: (selector: string): unknown[] =>
        selector === '[data-prefetch-scope="navbar"] a[href]' ? pageLinks.map(makeAnchor) : [],
      querySelector: (): null => null,
      addEventListener: (type: string, fn: () => void): void => {
        const set = listeners.get(type) ?? new Set<() => void>();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void): void => {
        listeners.get(type)?.delete(fn);
      },
    };

    Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });
    Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true });
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });

    try {
      const controller = setupPagePrefetcher();
      controller.scheduleForCurrentPage();
      expect(fetchedUrls).toEqual([]);

      // Tab becomes visible: kicks off at most 2 concurrent warms from page 0.
      visibilityState = "visible";
      for (const fn of listeners.get("visibilitychange") ?? []) fn();
      expect(fetchedUrls.length).toBe(2);
      expect(maxConcurrent).toBe(2);

      // Navigate rapidly through 2 more pages while the first 2 warms are still held open:
      // shared concurrency pool must NOT launch more than 2 concurrent warms!
      currentHref = `${ORIGIN}/docolin/docolin/page-1`;
      pageLinks = ["/docolin/docolin/b1", "/docolin/docolin/b2"];
      controller.scheduleForCurrentPage();

      currentHref = `${ORIGIN}/docolin/docolin/page-2`;
      pageLinks = ["/docolin/docolin/c1", "/docolin/docolin/c2"];
      controller.scheduleForCurrentPage();

      expect(fetchedUrls.length).toBe(2);
      expect(maxConcurrent).toBe(2);

      // Release the 2 old warms: pool drains page-2's queue (c1, c2), never page-0's stale a3 or page-1's b1/b2.
      pendingResolvers.shift()?.();
      pendingResolvers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(maxConcurrent).toBe(2);
      expect(fetchedUrls).toEqual([
        `${ORIGIN}/docolin/docolin/a1/__data.json?x-sveltekit-invalidated=01`,
        `${ORIGIN}/docolin/docolin/a2/__data.json?x-sveltekit-invalidated=01`,
        `${ORIGIN}/docolin/docolin/c1/__data.json?x-sveltekit-invalidated=01`,
        `${ORIGIN}/docolin/docolin/c2/__data.json?x-sveltekit-invalidated=01`,
      ]);

      while (pendingResolvers.length > 0) pendingResolvers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 10));

      controller.teardown();
      expect(listeners.get("visibilitychange")?.size ?? 0).toBe(0);
    } finally {
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
      Object.defineProperty(globalThis, "document", { value: prevDocument, configurable: true });
      Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    }
  });

  it("stops draining queued warms when Data Saver activates, connection drops to 2g, or the tab hides mid-queue", async () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevNavigator = globalThis.navigator;

    let visibilityState: "hidden" | "visible" = "visible";
    const connection = { saveData: false, effectiveType: "4g" };
    const pageLinks = [
      "/docolin/docolin/q1",
      "/docolin/docolin/q2",
      "/docolin/docolin/q3",
      "/docolin/docolin/q4",
    ];
    const listeners = new Map<string, Set<() => void>>();
    const fetchedUrls: string[] = [];
    const pendingResolvers: (() => void)[] = [];

    const fakeFetch = ((input: RequestInfo | URL): Promise<Response> => {
      fetchedUrls.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      return new Promise<Response>((resolve) => {
        pendingResolvers.push(() => {
          resolve(publicJsonResponse('{"ok":true}'));
        });
      });
    }) as typeof window.fetch;

    function makeAnchor(href: string): {
      getAttribute: (name: string) => string | null;
      hasAttribute: () => boolean;
      closest: () => null;
      getBoundingClientRect: () => DOMRect;
    } {
      return {
        getAttribute: (name: string): string | null => (name === "href" ? href : null),
        hasAttribute: (): boolean => false,
        closest: (): null => null,
        getBoundingClientRect: (): DOMRect =>
          ({ width: 100, height: 24, top: 0, bottom: 24, left: 0, right: 100 }) as DOMRect,
      };
    }

    const fakeWindow = {
      fetch: fakeFetch,
      location: { origin: ORIGIN, href: `${ORIGIN}/docolin/docolin/page-q` },
      innerHeight: 900,
      requestIdleCallback: (cb: () => void): number => {
        cb();
        return 1;
      },
      cancelIdleCallback: (): void => undefined,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };

    const fakeDocument = {
      get visibilityState(): "hidden" | "visible" {
        return visibilityState;
      },
      querySelectorAll: (selector: string): unknown[] =>
        selector === '[data-prefetch-scope="navbar"] a[href]' ? pageLinks.map(makeAnchor) : [],
      querySelector: (): null => null,
      addEventListener: (type: string, fn: () => void): void => {
        const set = listeners.get(type) ?? new Set<() => void>();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: () => void): void => {
        listeners.get(type)?.delete(fn);
      },
    };

    Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });
    Object.defineProperty(globalThis, "document", { value: fakeDocument, configurable: true });
    Object.defineProperty(globalThis, "navigator", {
      value: { connection },
      configurable: true,
    });

    try {
      const controller = setupPagePrefetcher();
      controller.scheduleForCurrentPage();
      expect(fetchedUrls.length).toBe(2);

      // Reader enables Data Saver while q1 and q2 are in flight: q3 and q4 must NOT start.
      connection.saveData = true;
      pendingResolvers.shift()?.();
      pendingResolvers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fetchedUrls).toEqual([
        `${ORIGIN}/docolin/docolin/q1/__data.json?x-sveltekit-invalidated=01`,
        `${ORIGIN}/docolin/docolin/q2/__data.json?x-sveltekit-invalidated=01`,
      ]);

      // Disable Data Saver and schedule again: q1/q2 are cached, q3/q4 launch;
      // hide the tab while q3/q4 are running, verify queued work pauses and resumes on visible.
      connection.saveData = false;
      pageLinks.push("/docolin/docolin/q5");
      controller.scheduleForCurrentPage();
      expect(fetchedUrls.length).toBe(4);

      visibilityState = "hidden";
      pendingResolvers.shift()?.();
      pendingResolvers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fetchedUrls.length).toBe(4);

      // Switching back to visible retries the remaining uncached target (q5).
      visibilityState = "visible";
      for (const fn of listeners.get("visibilitychange") ?? []) fn();
      expect(fetchedUrls).toEqual([
        `${ORIGIN}/docolin/docolin/q1/__data.json?x-sveltekit-invalidated=01`,
        `${ORIGIN}/docolin/docolin/q2/__data.json?x-sveltekit-invalidated=01`,
        `${ORIGIN}/docolin/docolin/q3/__data.json?x-sveltekit-invalidated=01`,
        `${ORIGIN}/docolin/docolin/q4/__data.json?x-sveltekit-invalidated=01`,
        `${ORIGIN}/docolin/docolin/q5/__data.json?x-sveltekit-invalidated=01`,
      ]);

      while (pendingResolvers.length > 0) pendingResolvers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
      controller.teardown();
    } finally {
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
      Object.defineProperty(globalThis, "document", { value: prevDocument, configurable: true });
      Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    }
  });
});

it("a transferred doco stats path never reuses the prior owner's evidence", async () => {
  for (const prefix of ["", "/fr", "/de"])
    for (const path of ["guide", "sub/guide.html"]) {
      const url = svelteKitDataUrl(new URL(ORIGIN + prefix + "/stats/o/p/" + path));
      let owner = "a";
      const request = mock(() =>
        Promise.resolve(
          publicJsonResponse(
            JSON.stringify({ api: "/api/stats/doco/" + owner, evidence: owner }),
            "public, max-age=0, s-maxage=900",
          ),
        ),
      );
      const cache = createDataPrefetchCache({ origin: ORIGIN, baseFetch: request });
      expect(await (await cache.fetch(url, {})).json()).toEqual({
        api: "/api/stats/doco/a",
        evidence: "a",
      });
      owner = "b";
      expect(await (await cache.fetch(url, {})).json()).toEqual({
        api: "/api/stats/doco/b",
        evidence: "b",
      });
      await cache.warm(url);
      expect(request).toHaveBeenCalledTimes(2);
    }
});
