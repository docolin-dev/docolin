import { describe, expect, test } from "bun:test";
import type { AnalyticsEngineDataset, ExecutionContext } from "@cloudflare/workers-types";
import { serializeDocoMeta } from "../../src/lib/analytics/meta";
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
      kindPath: "authoring/overview",
      locale: "en",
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
    expect(eventPoints[0]?.blobs?.[12]).toBe(VERSION_ID);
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
