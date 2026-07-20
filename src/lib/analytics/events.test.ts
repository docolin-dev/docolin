import { describe, expect, test } from "bun:test";
import {
  ANALYTICS_EVENTS,
  DATASET_EVENTS,
  DATASET_UNIQUES,
  EVENT_DIMENSIONS,
  buildEventDataPoint,
  buildUniqueDataPoint,
} from "./events";

// These tests are the enforcement of docolin's second privacy rule. They are not about
// plumbing: each one asserts that a specific fingerprintable row is unrepresentable.
describe("the whitelist forbids session-shaped rows", () => {
  test("no engagement event may carry a country", () => {
    for (const event of ["scroll_depth", "read_time", "read", "code_copy"] as const) {
      expect(EVENT_DIMENSIONS[event]).not.toContain("country");
    }
  });

  test("country never shares a row with a doco id", () => {
    for (const event of ANALYTICS_EVENTS) {
      const dimensions: readonly string[] = EVENT_DIMENSIONS[event];
      if (dimensions.includes("country")) expect(dimensions).not.toContain("docoId");
    }
  });

  test("a host never shares a row with an engagement bucket", () => {
    // No carve-outs: page_edit and source_view carry a host and must never gain a bucket, which
    // is exactly the pairing an exception here would quietly permit.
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
    expect(point.blobs[12]).toBe("version-1");
    expect(point.blobs).toHaveLength(13);
    expect(point.blobs.slice(2, 12).every((slot) => slot === "")).toBe(true);
  });

  test("attributes a page request to the exact served version", () => {
    const point = buildEventDataPoint("page_request", {
      docoId: "doco-1",
      projectId: "project-1",
      uaClass: "browser",
      botFamily: "",
      versionId: "version-3",
    });

    expect(point.blobs[12]).toBe("version-3");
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

  test("every event produces the same blob arity, so the rollup can select positionally", () => {
    const widths = new Set<number>();
    for (const event of ANALYTICS_EVENTS) {
      const dimensions = Object.fromEntries(EVENT_DIMENSIONS[event].map((d) => [d, "x"]));
      widths.add(buildEventDataPoint(event, dimensions as never).blobs.length);
    }
    expect(widths.size).toBe(1);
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
