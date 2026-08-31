import { describe, expect, test } from "bun:test";
import {
  ANALYTICS_EVENTS,
  DATASET_EVENTS,
  DATASET_UNIQUES,
  DIMENSIONS,
  EVENT_DIMENSIONS,
  UNIQUE_SCOPES,
  buildEventDataPoint,
  buildUniqueDataPoint,
  isUniqueScope,
  navigationDataPoints,
} from "./events";

const DOCO_ID = "11111111-1111-4111-8111-111111111111";
const VERSION_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";

// These tests are the enforcement of docolin's second privacy rule. They are not about
// plumbing: each one asserts that a specific fingerprintable row is unrepresentable.
describe("the whitelist forbids session-shaped rows", () => {
  test("a country may only ever sit beside a project", () => {
    // Generalised over every event rather than a hand-picked few, because the enumeration is what
    // goes stale: an event added later gets no assertion, and `search_run` already showed the
    // shape a list of engagement events misses, since it carries no doco to trip the rule below.
    // "Someone in country X searched topic Y" is as session-shaped as anything this file forbids.
    // page_geo is the one event a country belongs to, and a project is all it carries.
    for (const event of ANALYTICS_EVENTS) {
      const dimensions: readonly string[] = EVENT_DIMENSIONS[event];
      if (!dimensions.includes("country")) continue;
      expect([event, [...dimensions].sort()]).toEqual([event, ["country", "projectId"]]);
    }
  });

  test("country never shares a row with a doco id", () => {
    for (const event of ANALYTICS_EVENTS) {
      const dimensions: readonly string[] = EVENT_DIMENSIONS[event];
      if (dimensions.includes("country")) expect(dimensions).not.toContain("docoId");
    }
  });

  test("a host never shares a row with an engagement bucket", () => {
    // `referrer` is the only event carrying a host, and it must never also gain a bucket: a
    // referring site beside a reading depth is the pairing this whitelist exists to prevent.
    for (const event of ANALYTICS_EVENTS) {
      const dimensions: readonly string[] = EVENT_DIMENSIONS[event];
      if (dimensions.includes("host")) expect(dimensions).not.toContain("bucket");
    }
  });

  test("mcp_fetch is never split by authentication", () => {
    expect(EVENT_DIMENSIONS.mcp_fetch).toEqual(["docoId", "versionId"]);
  });

  test("mcp_connect never carries a doco", () => {
    expect(EVENT_DIMENSIONS.mcp_connect).not.toContain("docoId");
  });

  test("no event may carry a user, session, or referrer path", () => {
    const forbidden = ["userId", "sessionId", "ip", "userAgent", "referrer", "url", "query"];
    for (const event of ANALYTICS_EVENTS) {
      const dimensions: readonly string[] = EVENT_DIMENSIONS[event];
      for (const name of forbidden) expect(dimensions).not.toContain(name);
    }
  });
});

describe("buildEventDataPoint", () => {
  test("a forbidden dimension does not typecheck", () => {
    // The @ts-expect-error IS the assertion: if `country` ever becomes assignable to a
    // scroll_depth datapoint, this directive stops being used and svelte-check fails the
    // build. That makes the privacy rule a compile-time property, not a convention.
    const point = buildEventDataPoint("scroll_depth", {
      docoId: "d",
      bucket: "0-25",
      // @ts-expect-error country is not whitelisted for scroll_depth
      country: "DE",
    });
    expect(point.blobs).not.toContain("DE");
  });

  test("drops a dimension the event is not allowed to carry", () => {
    // A cast is the only way to express this, which is the point: the type system already
    // refuses it. This asserts the runtime backstop for a beacon body or a stray `as`.
    const point = buildEventDataPoint("scroll_depth", {
      docoId: "doco-1",
      bucket: "75-100",
      country: "DE",
    } as never);
    expect(point.blobs).not.toContain("DE");
  });

  test("writes the event name first and pads every unused slot", () => {
    const point = buildEventDataPoint("read", { docoId: "doco-1", versionId: "version-1" });
    expect(point.blobs[0]).toBe("read");
    expect(point.blobs[1]).toBe("doco-1");
    expect(point.blobs[11]).toBe("version-1");
    expect(point.blobs).toHaveLength(12);
    expect(point.blobs.slice(2, 11).every((slot) => slot === "")).toBe(true);
  });

  test("attributes a page request to the exact served version", () => {
    const point = buildEventDataPoint("page_request", {
      docoId: "doco-1",
      projectId: "project-1",
      uaClass: "browser",
      botFamily: "",
      versionId: "version-3",
    });

    expect(point.blobs[11]).toBe("version-3");
  });

  test("counts one and indexes on the doco", () => {
    const point = buildEventDataPoint("read", { docoId: "doco-1", versionId: "version-1" });
    expect(point.dataset).toBe(DATASET_EVENTS);
    expect(point.doubles).toEqual([1]);
    expect(point.indexes).toEqual(["doco-1"]);
  });

  test("indexes on the event name when there is no doco", () => {
    const point = buildEventDataPoint("mcp_tool_call", { tool: "search" });
    expect(point.indexes).toEqual(["mcp_tool_call"]);
  });

  test("clamps an oversized index to 96 bytes so distinct series cannot silently merge", () => {
    const point = buildEventDataPoint("read", {
      docoId: "d".repeat(200),
      versionId: "version-1",
    });
    expect(new TextEncoder().encode(point.indexes[0]).length).toBeLessThanOrEqual(96);
  });

  test("a multibyte index still fits after clamping, not one byte over", () => {
    // 94 ASCII bytes then a 3-byte character: a naive slice-then-decode turns the split
    // codepoint into a 3-byte U+FFFD and overshoots 96. The result must genuinely fit.
    const encoder = new TextEncoder();
    for (const padding of [93, 94, 95, 96]) {
      const point = buildEventDataPoint("read", {
        docoId: "d".repeat(padding) + "\u{1F996}",
        versionId: "version-1",
      });
      expect(encoder.encode(point.indexes[0]).length).toBeLessThanOrEqual(96);
    }
  });

  test("the blob order is exactly this, because stored rows are read back positionally", () => {
    // Appending is safe and needs the new name added at the END of this list. REORDERING is not:
    // the read path aliases blob{i+2} to DIMENSIONS[i], so a new build applies its own names to the
    // old rows' slots. Nothing throws and no row is dropped; the values are simply attributed to
    // the wrong dimension, into `stats_total`, which nothing ever recomputes, and into CC0 days a
    // reissue can withdraw but never correct.
    //
    // Positional assertions elsewhere pin four of the eleven dimension slots, which leaves every
    // permutation of the other seven passing the whole suite.
    expect([...DIMENSIONS]).toEqual([
      "docoId",
      "projectId",
      "surface",
      "uaClass",
      "botFamily",
      "tool",
      "clientFamily",
      "host",
      "bucket",
      "country",
      "versionId",
    ]);
  });

  test("every event produces the same blob arity, so the rollup can select positionally", () => {
    const widths = new Set<number>();
    for (const event of ANALYTICS_EVENTS) {
      const dimensions = Object.fromEntries(EVENT_DIMENSIONS[event].map((d) => [d, "x"]));
      widths.add(buildEventDataPoint(event, dimensions as never).blobs.length);
    }
    expect(widths.size).toBe(1);
  });
});

describe("navigationDataPoints", () => {
  const ua = { uaClass: "browser", botFamily: "" };
  const meta = { docoId: DOCO_ID, versionId: VERSION_ID, projectId: PROJECT_ID };

  test("a page that names no doco reports the request and no country", () => {
    // A country row is scoped to a project and says a doco of it was read from somewhere. For the
    // homepage or a browse page there is no project to carry, so the row would describe nothing
    // but a visit, which is the pairing the whitelist at the top of events.ts refuses.
    expect(navigationDataPoints(null, ua, "DE").map((point) => point.blobs[0])).toEqual([
      "page_request",
    ]);
    expect(navigationDataPoints(meta, ua, "DE").map((point) => point.blobs[0])).toEqual([
      "page_request",
      "page_geo",
    ]);
  });

  test("an edge that does not know the country reports only the request", () => {
    expect(navigationDataPoints(meta, ua, "").map((point) => point.blobs[0])).toEqual([
      "page_request",
    ]);
  });
});

describe("buildUniqueDataPoint", () => {
  test("indexes on the register so the series can never be sampled", () => {
    const point = buildUniqueDataPoint("doco", "doco-1", { index: 1234, rank: 7 });
    expect(point.dataset).toBe(DATASET_UNIQUES);
    expect(point.indexes).toEqual(["1234"]);
  });

  test("carries the rank as a double so the rollup can take max()", () => {
    const point = buildUniqueDataPoint("doco", "doco-1", { index: 0, rank: 31 });
    expect(point.doubles).toEqual([31]);
  });

  test("the site-scoped observation reveals no doco", () => {
    const point = buildUniqueDataPoint("site", "doco-1", { index: 5, rank: 2 });
    expect(point.blobs).toEqual(["site", "", ""]);
    expect(point.blobs).not.toContain("doco-1");
  });

  test("carries the project id for a project-scoped observation, and no doco or version", () => {
    const point = buildUniqueDataPoint("project", "project-1", { index: 5, rank: 2 });
    expect(point.blobs).toEqual(["project", "project-1", ""]);
  });

  test("attributes a doco unique observation to the exact served version", () => {
    const point = buildUniqueDataPoint(
      "doco_version",
      "doco-1",
      { index: 5, rank: 2 },
      "version-1",
    );
    expect(point.blobs).toEqual(["doco_version", "doco-1", "version-1"]);
  });

  test("rejects a version-scoped observation without a version id", () => {
    expect(() => buildUniqueDataPoint("doco_version", "doco-1", { index: 5, rank: 2 })).toThrow();
  });

  test("rejects an out-of-range register at the WAE boundary", () => {
    // A bad register here would enter WAE and silently corrupt the sketch the rollup rebuilds.
    expect(() => buildUniqueDataPoint("doco", "doco-1", { index: -1, rank: 1 })).toThrow();
    expect(() => buildUniqueDataPoint("doco", "doco-1", { index: 4096, rank: 1 })).toThrow();
    expect(() => buildUniqueDataPoint("doco", "doco-1", { index: 1.5, rank: 1 })).toThrow();
    expect(() => buildUniqueDataPoint("doco", "doco-1", { index: 0, rank: 0 })).toThrow();
    expect(() => buildUniqueDataPoint("doco", "doco-1", { index: 0, rank: 32 })).toThrow();
  });
});

describe("isUniqueScope", () => {
  test("admits every stored scope and nothing else", () => {
    for (const scope of UNIQUE_SCOPES) expect(isUniqueScope(scope)).toBe(true);
    // The rollup drops a row this refuses, so a scope a deployed Worker still writes and this
    // build no longer names goes missing with no error: the chart it fed just stops filling in.
    expect(isUniqueScope("doco_versions")).toBe(false);
    expect(isUniqueScope("Doco")).toBe(false);
    expect(isUniqueScope("")).toBe(false);
    expect(isUniqueScope("kind")).toBe(false);
  });
});
