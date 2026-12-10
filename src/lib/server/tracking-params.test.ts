import { describe, expect, it } from "bun:test";
import {
  TRACKING_REDIRECT_CACHE_CONTROL,
  createTrackingParamsHandle,
  isTrackingParam,
  shouldSkipTrackingStrip,
  stripTrackingParamsFromUrl,
} from "./tracking-params";

const LOCALES = ["en", "de"] as const;

function makeEvent(
  url: string,
  method = "GET",
): { request: Request; url: URL; route: { id: string | null } } {
  return {
    request: new Request(url, { method }),
    url: new URL(url),
    route: { id: null },
  };
}

describe("isTrackingParam", () => {
  it("matches utm_* prefixes and known click/share ids case-insensitively", () => {
    for (const key of [
      "utm_source",
      "UTM_MEDIUM",
      "utm_campaign",
      "fbclid",
      "FbClId",
      "gclid",
      "gbraid",
      "wbraid",
      "srsltid",
      "msclkid",
      "twclid",
      "ttclid",
      "li_fat_id",
      "igshid",
      "mc_cid",
      "mc_eid",
      "ref",
      "ref_src",
      "s",
      "si",
    ]) {
      expect(isTrackingParam(key)).toBe(true);
    }
  });

  it("does not match legitimate docolin query parameters", () => {
    for (const key of [
      "q",
      "kind",
      "applies_to",
      "type",
      "status",
      "doc_lang",
      "verified",
      "min_pango",
      "sort",
      "mode",
      "limit",
      "offset",
      "facets",
      "setup",
      "url",
      "returnTo",
      "code",
      "state",
      "utm",
    ]) {
      expect(isTrackingParam(key)).toBe(false);
    }
  });
});

describe("shouldSkipTrackingStrip", () => {
  it("skips internal, API, OG, raw, sitemap, verify, data, and auth paths including localized variants", () => {
    for (const path of [
      "/api/search",
      "/de/api/doco-preview",
      "/_app/immutable/entry.js",
      "/og/doco/docolin/docolin/index",
      "/raw/docolin/docolin/index",
      "/de/raw/docolin/docolin/index",
      "/DE/raw/docolin/docolin/index",
      "/%72aw/docolin/docolin/index",
      "/sitemap.xml",
      "/sitemap.%78ml",
      "/verify/one-time-token",
      "/de/verify/one-time-token",
      "/DE/verify/one-time-token",
      "/%76erify/one-time-token",
      "/%E0%A4%A/verify/token",
      "/callback",
      "/de/callback",
      "/signin",
      "/de/signin",
      "/signout",
      "/onboarding",
      "/de/onboarding",
      "/dashboard/admin",
      "/dashboard/admin/claims",
      "/de/dashboard/admin/moderation",
      "/docolin/docolin/intro/__data.json",
      "/docolin/docolin/intro.html__data.json",
      "/docolin/docolin/intro/__route.js",
    ]) {
      expect(shouldSkipTrackingStrip(path, LOCALES)).toBe(true);
    }
  });

  it("does not skip normal pages, double-encoded %25 paths, or org slugs that share a word prefix", () => {
    for (const path of [
      "/",
      "/de",
      "/docolin/docolin",
      "/de/docolin/docolin/authoring/overview",
      "/search",
      "/apiary/docs/guide",
      "/signinfo/project/intro",
      "/rawdata/project/intro",
      "/verifyme/project/intro",
      "/%2572aw/docolin/docolin/index",
      "/docolin/%252fdocs",
    ]) {
      expect(shouldSkipTrackingStrip(path, LOCALES)).toBe(false);
    }
  });
});

describe("stripTrackingParamsFromUrl", () => {
  it("strips tracking params and returns the bare canonical URL when none remain", () => {
    const clean = stripTrackingParamsFromUrl(
      new URL("https://docolin.com/docolin/docolin?utm_source=hn&fbclid=abc123&s=20"),
      LOCALES,
    );
    expect(clean?.href).toBe("https://docolin.com/docolin/docolin");
  });

  it("preserves non-tracking query parameters and locale prefixes", () => {
    const search = stripTrackingParamsFromUrl(
      new URL("https://docolin.com/de/search?q=firewall&utm_source=newsletter&ref=reddit"),
      LOCALES,
    );
    expect(search?.href).toBe("https://docolin.com/de/search?q=firewall");

    const discussions = stripTrackingParamsFromUrl(
      new URL("https://docolin.com/docolin/docolin/intro/discussions?status=open&gclid=xyz"),
      LOCALES,
    );
    expect(discussions?.href).toBe(
      "https://docolin.com/docolin/docolin/intro/discussions?status=open",
    );
  });

  it("strips duplicate and mixed-case tracking params", () => {
    const clean = stripTrackingParamsFromUrl(
      new URL("https://docolin.com/docolin/docolin?utm_source=a&UTM_SOURCE=b&utm_source=c"),
      LOCALES,
    );
    expect(clean?.href).toBe("https://docolin.com/docolin/docolin");
  });

  it("returns null when there are no tracking params or only a bare question mark", () => {
    expect(
      stripTrackingParamsFromUrl(new URL("https://docolin.com/docolin/docolin"), LOCALES),
    ).toBeNull();
    expect(
      stripTrackingParamsFromUrl(new URL("https://docolin.com/docolin/docolin?"), LOCALES),
    ).toBeNull();
    expect(
      stripTrackingParamsFromUrl(new URL("https://docolin.com/search?q=linux"), LOCALES),
    ).toBeNull();
  });
});

describe("createTrackingParamsHandle", () => {
  it("returns a cacheable 301 redirect without invoking resolve for GET/HEAD with tracking params", async () => {
    const handle = createTrackingParamsHandle(LOCALES);
    for (const method of ["GET", "HEAD"]) {
      let resolved = false;
      const event = makeEvent(
        "https://docolin.com/docolin/docolin/concepts/overview?utm_source=x&fbclid=1",
        method,
      );
      const res = await handle({
        event: event as never,
        resolve: () => {
          resolved = true;
          return Promise.resolve(new Response("ok"));
        },
      });
      expect(resolved).toBe(false);
      expect(res.status).toBe(301);
      expect(res.headers.get("location")).toBe(
        "https://docolin.com/docolin/docolin/concepts/overview",
      );
      expect(res.headers.get("cache-control")).toBe(TRACKING_REDIRECT_CACHE_CONTROL);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("never redirects non-GET/HEAD requests or skipped routes", async () => {
    const handle = createTrackingParamsHandle(LOCALES);
    for (const [url, method] of [
      ["https://docolin.com/docolin/docolin?utm_source=x", "POST"],
      ["https://docolin.com/api/search?q=linux&utm_source=x", "GET"],
      ["https://docolin.com/callback?code=abc&state=xyz&ref=1", "GET"],
      ["https://docolin.com/verify/one-time-token?utm_source=email", "GET"],
      ["https://docolin.com/de/verify/one-time-token?ref=1", "GET"],
      ["https://docolin.com/DE/verify/one-time-token?utm_source=email", "GET"],
      ["https://docolin.com/%76erify/one-time-token?utm_source=email", "GET"],
      ["https://docolin.com/raw/docolin/docolin/index?utm_source=x", "GET"],
      ["https://docolin.com/%72aw/docolin/docolin/index?utm_source=x", "GET"],
      ["https://docolin.com/DE/%72aw/docolin/docolin/index?utm_source=x", "GET"],
      ["https://docolin.com/sitemap.xml?utm_source=x", "GET"],
      ["https://docolin.com/sitemap.%78ml?utm_source=x", "GET"],
    ] as const) {
      let resolved = false;
      const event = makeEvent(url, method);
      const res = await handle({
        event: event as never,
        resolve: () => {
          resolved = true;
          return Promise.resolve(new Response("ok"));
        },
      });
      expect(resolved).toBe(true);
      expect(res.status).toBe(200);
    }
  });

  it("never redirects realistic SvelteKit data, remote, sub, or route-resolution requests", async () => {
    const handle = createTrackingParamsHandle(LOCALES);
    const cases = [
      // SvelteKit strips /__data.json and x-sveltekit-invalidated from event.url
      // before calling handle(), setting isDataRequest = true.
      {
        request: new Request(
          "https://docolin.com/docolin/docolin/__data.json?ref=1&x-sveltekit-invalidated=01",
        ),
        url: new URL("https://docolin.com/docolin/docolin?ref=1"),
        isDataRequest: true,
        isRemoteRequest: false,
        isSubRequest: false,
      },
      // Remote function requests replace event.url from x-sveltekit-pathname/search.
      {
        request: new Request("https://docolin.com/_app/remote/abc123?utm_source=x"),
        url: new URL("https://docolin.com/docolin/docolin?utm_source=x"),
        isDataRequest: false,
        isRemoteRequest: true,
        isSubRequest: false,
      },
      // Internal event.fetch() sub-requests.
      {
        request: new Request("https://docolin.com/docolin/docolin?utm_source=x"),
        url: new URL("https://docolin.com/docolin/docolin?utm_source=x"),
        isDataRequest: false,
        isRemoteRequest: false,
        isSubRequest: true,
      },
      // Client-side route resolution requests strip /__route.js from event.url
      // while leaving isDataRequest = false.
      {
        request: new Request("https://docolin.com/docolin/docolin/__route.js?utm_source=x"),
        url: new URL("https://docolin.com/docolin/docolin?utm_source=x"),
        route: { id: null },
        isDataRequest: false,
        isRemoteRequest: false,
        isSubRequest: false,
      },
    ];

    for (const event of cases) {
      let resolved = false;
      const res = await handle({
        event: event as never,
        resolve: () => {
          resolved = true;
          return Promise.resolve(new Response("ok"));
        },
      });
      expect(resolved).toBe(true);
      expect(res.status).toBe(200);
    }
  });

  it("skips when SvelteKit already matched an excluded event.route.id", async () => {
    const handle = createTrackingParamsHandle(LOCALES);
    let resolved = false;
    const res = await handle({
      event: {
        request: new Request("https://docolin.com/custom-alias?utm_source=x"),
        url: new URL("https://docolin.com/custom-alias?utm_source=x"),
        route: { id: "/verify/[token]" },
        isDataRequest: false,
        isRemoteRequest: false,
        isSubRequest: false,
      } as never,
      resolve: () => {
        resolved = true;
        return Promise.resolve(new Response("ok"));
      },
    });
    expect(resolved).toBe(true);
    expect(res.status).toBe(200);
  });
});
