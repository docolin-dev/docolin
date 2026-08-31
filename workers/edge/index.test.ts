import { describe, expect, test } from "bun:test";
import type { AnalyticsEngineDataset, ExecutionContext } from "@cloudflare/workers-types";
import { DIMENSIONS } from "../../src/lib/analytics/events";
import { DOCO_META_HEADER, serializeDocoMeta } from "../../src/lib/analytics/meta";
import edgeWorker, { buildUpstreamRequest, rewriteUpstreamLocation } from "./index";

// Real uuids: parseDocoMeta rejects anything else, so the beacon 400s before writing a point.
const DOCO_ID = "11111111-1111-4111-8111-111111111111";
const VERSION_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";

function noop(): void {
  // Intentionally empty.
}

describe("buildUpstreamRequest", () => {
  test("preserves path and query while translating a same-origin POST", () => {
    const request = new Request("https://docolin.com/de/dashboard?action=save", {
      method: "POST",
      headers: { origin: "https://docolin.com", "content-type": "text/plain" },
      body: "payload",
    });
    const upstream = buildUpstreamRequest(request, "https://ssr.docolin.com");

    expect(upstream.url).toBe("https://ssr.docolin.com/de/dashboard?action=save");
    expect(upstream.headers.get("origin")).toBe("https://ssr.docolin.com");
    expect(upstream.method).toBe("POST");
    expect(upstream.redirect).toBe("manual");
  });

  test("does not bless a cross-origin request", () => {
    const request = new Request("https://docolin.com/action", {
      method: "POST",
      headers: { origin: "https://malicious.example" },
    });
    const upstream = buildUpstreamRequest(request, "https://ssr.docolin.com");

    expect(upstream.headers.get("origin")).toBe("https://malicious.example");
  });

  test("does not treat a double-slash path as a new authority", () => {
    const request = new Request("https://docolin.com//malicious.example/path?value=1");
    const upstream = buildUpstreamRequest(request, "https://ssr.docolin.com");

    expect(upstream.url).toBe("https://ssr.docolin.com//malicious.example/path?value=1");
  });
});

describe("rewriteUpstreamLocation", () => {
  test("keeps redirects on the reader-facing hostname", () => {
    const response = new Response(null, {
      status: 303,
      headers: { location: "https://ssr.docolin.com/de/dashboard?ready=1" },
    });
    const rewritten = rewriteUpstreamLocation(
      response,
      "https://docolin.com",
      "https://ssr.docolin.com",
    );

    expect(rewritten.headers.get("location")).toBe("https://docolin.com/de/dashboard?ready=1");
  });

  test("preserves relative and external redirects", () => {
    const relative = new Response(null, { status: 302, headers: { location: "/signin" } });
    const external = new Response(null, {
      status: 302,
      headers: { location: "https://auth.example/callback" },
    });

    expect(
      rewriteUpstreamLocation(relative, "https://docolin.com", "https://ssr.docolin.com"),
    ).toBe(relative);
    expect(
      rewriteUpstreamLocation(external, "https://docolin.com", "https://ssr.docolin.com"),
    ).toBe(external);
  });

  test("keeps a double-slash redirect path on the public authority", () => {
    const response = new Response(null, {
      status: 302,
      headers: { location: "https://ssr.docolin.com//malicious.example/path" },
    });

    expect(
      rewriteUpstreamLocation(
        response,
        "https://docolin.com",
        "https://ssr.docolin.com",
      ).headers.get("location"),
    ).toBe("https://docolin.com//malicious.example/path");
  });
});

interface CapturedPoint {
  blobs?: string[];
  indexes?: string[];
  doubles?: number[];
}

/**
 * Drives one proxied request all the way through `recordResponse`, which is the path every full
 * page load takes and the only one that sees a Referer, a country or a raw fetch.
 *
 * It runs inside `ctx.waitUntil`, after the response has been returned, so a test that only
 * awaits `fetch` observes nothing. The upstream is stubbed because `proxy` really fetches it.
 */
async function proxied(
  request: Request,
  upstream: Response,
  env: Partial<Record<string, string>> = {},
): Promise<{ events: CapturedPoint[]; uniques: CapturedPoint[] }> {
  const events: CapturedPoint[] = [];
  const uniques: CapturedPoint[] = [];
  const pending: Promise<unknown>[] = [];
  const context = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException: noop,
  } as unknown as ExecutionContext;

  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.resolve(upstream)) as typeof fetch;
  try {
    await edgeWorker.fetch(
      request,
      {
        SSR_ORIGIN: "https://ssr.docolin.com",
        EVENTS: {
          writeDataPoint: (point: CapturedPoint) => events.push(point),
        } as unknown as AnalyticsEngineDataset,
        UNIQUES: {
          writeDataPoint: (point: CapturedPoint) => uniques.push(point),
        } as unknown as AnalyticsEngineDataset,
        ...env,
      },
      context,
    );
    await Promise.all(pending);
  } finally {
    globalThis.fetch = realFetch;
  }
  return { events, uniques };
}

function docoPage(contentType: string): Response {
  return new Response("<html></html>", {
    headers: {
      "content-type": contentType,
      [DOCO_META_HEADER]: serializeDocoMeta({
        docoId: DOCO_ID,
        versionId: VERSION_ID,
        projectId: PROJECT_ID,
      }),
    },
  });
}

const eventNames = (points: CapturedPoint[]): (string | undefined)[] =>
  points.map((point) => point.blobs?.[0]);

describe("what counts as a page read", () => {
  // These three gates are the difference between "a reader opened a page" and "a browser fetched
  // a file". Each of them, removed, turns every asset and API call on the site into a page_request
  // AND a unique register, so counts inflate by an order of magnitude and the site's k floor opens
  // on traffic nobody read. All three fail closed and none is visible to a reader.
  //
  // Every fixture here carries a secret and a client address, because without them
  // `visitorRegister` returns null and the register half of each assertion would hold however
  // broken the gate was.
  const reader = (path: string): Request =>
    new Request(`https://docolin.com${path}`, {
      headers: { "user-agent": "Mozilla/5.0", "cf-connecting-ip": "203.0.113.7" },
    });
  const epoch = String(new Date().getUTCFullYear());
  const env = { [`ANALYTICS_SECRET_${epoch}`]: "test-secret" };

  test("an asset is not a read", async () => {
    const { events, uniques } = await proxied(
      reader("/app.css"),
      new Response("body{}", { headers: { "content-type": "text/css" } }),
      env,
    );

    expect(events).toEqual([]);
    expect(uniques).toEqual([]);
  });

  test("a page that did not load is not a read", async () => {
    const { events, uniques } = await proxied(
      reader("/acme/docs/gone"),
      new Response("<html>not found</html>", {
        status: 404,
        headers: { "content-type": "text/html" },
      }),
      env,
    );

    expect(events).toEqual([]);
    expect(uniques).toEqual([]);
  });

  test("a SvelteKit data preload is not a read", async () => {
    // The reader already counted when the page itself was served. Counting the preload as well
    // would double every client-side navigation, and write all four registers a second time.
    const { events, uniques } = await proxied(
      reader("/acme/docs/intro/__data.json"),
      docoPage("text/html"),
      env,
    );

    expect(events).toEqual([]);
    expect(uniques).toEqual([]);
  });

  test("a real page read, under the same fixture, does write both", async () => {
    // The control. Without it the three assertions above could all hold because the fixture is
    // inert rather than because the gates work.
    const { events, uniques } = await proxied(
      reader("/acme/docs/intro"),
      docoPage("text/html"),
      env,
    );

    expect(events.map((point) => point.blobs?.[0])).toContain("page_request");
    // The whole blob, not just the scope. A register is (scope, subject, version), and passing the
    // wrong id builds a well-formed row for a subject that does not exist: the rollup drops it
    // against `knownProjectIds`, so that scope's sketches silently stop existing, no subject ever
    // shows readers, and no breakdown gate for it ever opens. Nothing errors at any point.
    expect(uniques.map((point) => point.blobs)).toEqual([
      ["site", "", ""],
      ["project", PROJECT_ID, ""],
      ["doco", DOCO_ID, ""],
      ["doco_version", DOCO_ID, VERSION_ID],
    ]);
  });
});

describe("proxied page reads", () => {
  test("stores a referrer as a bare host, never the URL the reader came from", async () => {
    // The path is the leak: "/private-wiki/incident-4471" says what someone was doing on another
    // site. Only the host may be stored, and only ever as its own event.
    const { events } = await proxied(
      new Request("https://docolin.com/acme/docs/intro", {
        headers: {
          referer: "https://News.Example.COM/tech/story?utm_source=x#section",
          "user-agent": "Mozilla/5.0",
        },
      }),
      docoPage("text/html; charset=utf-8"),
    );

    const referrer = events.find((point) => point.blobs?.[0] === "referrer");
    expect(referrer?.blobs?.[1]).toBe(DOCO_ID);
    expect(referrer?.blobs?.[DIMENSIONS.indexOf("host") + 1]).toBe("news.example.com");
    // Not just "the host slot is right": no slot may carry the path, whatever the shape changes to.
    expect(referrer?.blobs?.some((blob) => blob.includes("/"))).toBe(false);
  });

  test("does not report docolin as its own referrer", async () => {
    // Every internal navigation and every prefetch-on-hover carries one, so counting them would
    // make docolin far and away its own busiest referrer and bury every real source.
    const { events } = await proxied(
      new Request("https://docolin.com/acme/docs/intro", {
        headers: { referer: "https://docolin.com/acme/docs/other", "user-agent": "Mozilla/5.0" },
      }),
      docoPage("text/html"),
    );

    expect(eventNames(events)).not.toContain("referrer");
  });

  test("a raw fetch earns no unique register either", async () => {
    // The viewer's own "copy markdown" hits this route from the reader's browser, so these
    // requests carry a browser class and the reader's address. The register would either repeat
    // the one the page load already wrote, or count a reader who never opened the page, through
    // a route documented as backing the MCP tool and direct curl access. Unique readers gate
    // every breakdown, so a page read is what that figure takes as evidence.
    const epoch = String(new Date().getUTCFullYear());
    const { events, uniques } = await proxied(
      new Request("https://docolin.com/raw/acme/docs/intro", {
        headers: { "user-agent": "Mozilla/5.0", "cf-connecting-ip": "203.0.113.7" },
      }),
      docoPage("text/markdown"),
      { [`ANALYTICS_SECRET_${epoch}`]: "test-secret" },
    );

    expect(uniques).toEqual([]);
    expect(eventNames(events)).toEqual(["raw_fetch"]);
  });

  test("a raw fetch reports itself and nothing else", async () => {
    // raw_fetch counts a different act by a different kind of client. A country or a referrer
    // beside it would sit next to a page-request total that never counted the same requests.
    const { events } = await proxied(
      new Request("https://docolin.com/raw/acme/docs/intro", {
        headers: { referer: "https://news.example.com/tech", "user-agent": "Mozilla/5.0" },
      }),
      docoPage("text/markdown"),
    );

    expect(eventNames(events)).toEqual(["raw_fetch"]);
  });

  test("a crawler earns no unique register, however it arrives", async () => {
    // A unique count is not just a displayed figure: it is the gate that opens a subject's
    // breakdowns, on the page and in every export written meanwhile. A bot fleet
    // clearing the floor would publish a quiet doco's referrers and countries, which is the same
    // attack the reader floor exists to stop, arriving through the other door. Both entry points
    // are checked, because the rule has to hold whether a reader loads a page or navigates
    // inside one.
    const epoch = String(new Date().getUTCFullYear());
    const env = { [`ANALYTICS_SECRET_${epoch}`]: "test-secret" };
    const headers = { "user-agent": "Googlebot/2.1", "cf-connecting-ip": "203.0.113.7" };

    const proxy = await proxied(
      new Request("https://docolin.com/acme/docs/intro", { headers }),
      docoPage("text/html"),
      env,
    );
    expect(proxy.uniques).toEqual([]);
    // The page read itself is still counted, classified as a bot. Only the register is refused.
    expect(eventNames(proxy.events)).toContain("page_request");

    const beacon = await proxied(
      new Request("https://docolin.com/api/e/navigation", {
        method: "POST",
        headers: { ...headers, origin: "https://docolin.com", "sec-fetch-site": "same-origin" },
        body: serializeDocoMeta({ docoId: DOCO_ID, versionId: VERSION_ID, projectId: PROJECT_ID }),
      }),
      docoPage("text/html"),
      env,
    );
    expect(beacon.uniques).toEqual([]);
  });

  test("identifies a reader by the address Cloudflare vouches for, not a forwarded header", async () => {
    // `x-forwarded-for` is whatever the client sent. Keying uniques off it would let one machine
    // present itself as thousands of readers, and would count nobody correctly.
    const epoch = String(new Date().getUTCFullYear());
    const request = (headers: Record<string, string>): Request =>
      new Request("https://docolin.com/acme/docs/intro", {
        headers: { "user-agent": "Mozilla/5.0", ...headers },
      });

    const forged = await proxied(
      request({ "x-forwarded-for": "203.0.113.7" }),
      docoPage("text/html"),
      {
        [`ANALYTICS_SECRET_${epoch}`]: "test-secret",
      },
    );
    const real = await proxied(
      request({ "cf-connecting-ip": "203.0.113.7" }),
      docoPage("text/html"),
      {
        [`ANALYTICS_SECRET_${epoch}`]: "test-secret",
      },
    );

    expect(forged.uniques).toEqual([]);
    // All four scopes, by name. `length > 0` would hold with the three doco-scoped writes deleted,
    // which leaves every per-doco and per-project unique count permanently zero: fail-closed, so
    // every breakdown on every doco simply stops publishing and nothing anywhere errors.
    expect(real.uniques.map((point) => point.blobs?.[0])).toEqual([
      "site",
      "project",
      "doco",
      "doco_version",
    ]);
  });
});

describe("SPA navigation analytics", () => {
  test("counts a completed same-origin navigation without relying on data preloads", async () => {
    const eventPoints: { blobs?: string[] }[] = [];
    const events = {
      writeDataPoint(point: { blobs?: string[] }) {
        eventPoints.push(point);
      },
    } as unknown as AnalyticsEngineDataset;
    const uniques = {
      writeDataPoint: noop,
    } as unknown as AnalyticsEngineDataset;
    const context = {
      waitUntil: noop,
      passThroughOnException: noop,
    } as unknown as ExecutionContext;
    const body = serializeDocoMeta({
      docoId: DOCO_ID,
      versionId: VERSION_ID,
      projectId: PROJECT_ID,
    });
    const request = new Request("https://docolin.com/api/e/navigation", {
      method: "POST",
      headers: {
        origin: "https://docolin.com",
        "sec-fetch-site": "same-origin",
        "user-agent": "Googlebot/2.1",
      },
      body,
    });

    const response = await edgeWorker.fetch(
      request,
      {
        SSR_ORIGIN: "https://ssr.docolin.com",
        EVENTS: events,
        UNIQUES: uniques,
      },
      context,
    );

    expect(response.status).toBe(204);
    expect(eventPoints.map((point) => point.blobs?.[0])).toEqual(["page_request"]);
    expect(eventPoints[0]?.blobs?.slice(1, 3)).toEqual([DOCO_ID, PROJECT_ID]);
    expect(eventPoints[0]?.blobs?.[11]).toBe(VERSION_ID);
  });

  test("rejects beacon batches from another origin", async () => {
    // The same line as the navigation case below, in the other handler, and it needs asking twice:
    // the beacon carries the reader-action and search events, and a read total is one half of both
    // `publishesUniqueCount` and `publishesBreakdownBucket`. Registers are derived server-side and
    // so cannot be forged, but reads can, and forged reads are what the reader floor is guarding.
    let writeCount = 0;
    const dataset = {
      writeDataPoint() {
        writeCount += 1;
      },
    } as unknown as AnalyticsEngineDataset;
    const context = {
      waitUntil: noop,
      passThroughOnException: noop,
    } as unknown as ExecutionContext;
    const request = new Request("https://docolin.com/api/e", {
      method: "POST",
      headers: {
        origin: "https://malicious.example",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ events: [{ event: "read", docoId: DOCO_ID }] }),
    });

    const response = await edgeWorker.fetch(
      request,
      {
        SSR_ORIGIN: "https://ssr.docolin.com",
        EVENTS: dataset,
        UNIQUES: dataset,
      },
      context,
    );

    expect(response.status).toBe(403);
    expect(writeCount).toBe(0);
  });

  test("rejects navigation reports from another origin", async () => {
    let writeCount = 0;
    const dataset = {
      writeDataPoint() {
        writeCount += 1;
      },
    } as unknown as AnalyticsEngineDataset;
    const context = {
      waitUntil: noop,
      passThroughOnException: noop,
    } as unknown as ExecutionContext;
    const request = new Request("https://docolin.com/api/e/navigation", {
      method: "POST",
      headers: {
        origin: "https://malicious.example",
        "sec-fetch-site": "cross-site",
      },
      body: "doco;version;project;kind;en",
    });

    const response = await edgeWorker.fetch(
      request,
      {
        SSR_ORIGIN: "https://ssr.docolin.com",
        EVENTS: dataset,
        UNIQUES: dataset,
      },
      context,
    );

    expect(response.status).toBe(403);
    expect(writeCount).toBe(0);
  });
});
