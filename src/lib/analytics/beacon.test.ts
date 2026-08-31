import { describe, expect, test } from "bun:test";
import {
  beaconBatchDataPoints,
  beaconDataPoint,
  MAX_BEACON_BYTES,
  MAX_BEACON_EVENTS,
  MAX_NAVIGATION_BYTES,
  readCappedBody,
} from "./beacon";

const DOCO_ID = "11111111-1111-4111-8111-111111111111";
const VERSION_ID = "22222222-2222-4222-8222-222222222222";

describe("beaconDataPoint", () => {
  test("re-buckets raw engagement values at the trusted edge", () => {
    expect(beaconDataPoint({ event: "scroll_depth", docoId: DOCO_ID, value: 0.76 })?.blobs[9]).toBe(
      "75-100",
    );
    expect(beaconDataPoint({ event: "read_time", docoId: DOCO_ID, value: 61_000 })?.blobs[9]).toBe(
      "1-3m",
    );
  });

  test("attributes versioned doco actions to the served version", () => {
    const point = beaconDataPoint({ event: "read", docoId: DOCO_ID, versionId: VERSION_ID });
    expect(point?.blobs[11]).toBe(VERSION_ID);
  });

  test("drops a version id that is not one, rather than storing it", () => {
    // This endpoint is public and unauthenticated, and the blobs are not length-bounded the way
    // the index is, so a version id taken on trust is arbitrary caller text written into storage.
    // The doco id beside it is checked and tested; this one was checked and not.
    for (const versionId of ["../../etc/passwd", "x".repeat(5000), 42, null, {}]) {
      const point = beaconDataPoint({ event: "read", docoId: DOCO_ID, versionId });
      expect([versionId, point?.blobs[11]]).toEqual([versionId, ""]);
    }
  });

  test("a contribution click records no part of its target url", () => {
    // The forge host is fixed by the doco's own git source, so a caller-supplied one is never
    // stored. The event counts the click and nothing else.
    const point = beaconDataPoint({
      event: "page_edit",
      docoId: DOCO_ID,
      // Untyped extra, because BeaconInput has no such field: a body carrying one anyway must
      // still get none of it stored.
      ...{ url: "https://attacker.example/example/project/edit/main/secret?token=nope" },
    });
    expect(point).not.toBeNull();
    expect(point?.blobs.join(" ")).not.toContain("attacker.example");
    expect(point?.blobs.join(" ")).not.toContain("secret");
  });

  test("never accepts a query string for zero-result search", () => {
    const point = beaconDataPoint({
      event: "search_zero",
      surface: "search",
      bucket: "hardware/gpu",
      query: "rare private-shaped query",
    });
    expect(point?.blobs.join(" ")).not.toContain("rare private-shaped query");
  });

  test("counts a search run with its surface and kind filter, never its text", () => {
    const point = beaconDataPoint({
      event: "search_run",
      surface: "palette",
      bucket: "hardware/gpu",
      query: "rare private-shaped query",
    });
    expect(point?.blobs[0]).toBe("search_run");
    expect(point?.blobs[3]).toBe("palette");
    expect(point?.blobs[9]).toBe("hardware/gpu");
    expect(point?.blobs.join(" ")).not.toContain("rare private-shaped query");
  });

  test("refuses a browser's claim to have served a page", () => {
    // The events the server writes from a real response, or from its own handlers. A browser that
    // could report them could inflate page requests, invent a country for a doco, or fabricate AI
    // fetches, and every one of those figures is published as server-counted.
    // No cast: the payload arrives as parsed JSON, so the event name really is an arbitrary
    // string here and `isBeaconEvent` is the only thing standing between a browser and these.
    for (const event of ["page_request", "page_geo", "raw_fetch", "referrer", "mcp_fetch"]) {
      expect(beaconDataPoint({ event, docoId: DOCO_ID })).toBeNull();
    }
  });

  test("refuses a browser's claim to be an AI client", () => {
    // Only the MCP handler may write the mcp surface, and it builds its datapoints directly.
    // Accepting it here would let anyone inflate the AI-search figures from a browser.
    expect(beaconDataPoint({ event: "search_run", surface: "mcp", bucket: "all" })).toBeNull();
    expect(
      beaconDataPoint({ event: "search_impression", surface: "mcp", docoId: DOCO_ID }),
    ).toBeNull();
  });

  test("rejects a search run with no surface, and treats a missing kind as unfiltered", () => {
    expect(beaconDataPoint({ event: "search_run", bucket: "all" })).toBeNull();
    expect(beaconDataPoint({ event: "search_run", surface: "palette" })?.blobs[9]).toBe("ALL");
  });

  test("never lets a typed phrase reach the kind bucket", () => {
    // A kind arrives from a ?kind= query or an AI's tool argument, and nothing downstream
    // rejects an unknown one, so an arbitrary sentence would otherwise be stored and exported.
    const point = beaconDataPoint({
      event: "search_run",
      surface: "search",
      bucket: "fix nvidia 550 black screen on fedora 41",
    });
    expect(point?.blobs[9]).toBe("OTHER");

    const real = beaconDataPoint({ event: "search_run", surface: "search", bucket: "os/linux" });
    expect(real?.blobs[9]).toBe("os/linux");
  });

  test("rejects malformed ids, ranks, surfaces, and buckets", () => {
    expect(beaconDataPoint({ event: "read", docoId: "no" })).toBeNull();
    expect(
      beaconDataPoint({ event: "search_click", docoId: DOCO_ID, surface: "other", value: 0 }),
    ).toBeNull();
    expect(beaconDataPoint({ event: "tab_choice", docoId: DOCO_ID, bucket: "" })).toBeNull();
  });
});

describe("beaconBatchDataPoints", () => {
  test("drops invalid items without discarding valid siblings", () => {
    expect(
      beaconBatchDataPoints([
        { event: "read", docoId: DOCO_ID },
        { event: "read", docoId: "bad" },
      ]),
    ).toHaveLength(1);
  });

  test("rejects an oversized batch and accepts one exactly at the cap", () => {
    const batch = (length: number): unknown[] =>
      Array.from({ length }, () => ({ event: "read", docoId: DOCO_ID }));

    expect(beaconBatchDataPoints(batch(MAX_BEACON_EVENTS + 1))).toEqual([]);
    // The documented maximum has to be accepted, or a client sending exactly it loses the whole
    // batch silently. Only one past the cap was tested, so the boundary itself was free.
    expect(beaconBatchDataPoints(batch(MAX_BEACON_EVENTS))).toHaveLength(MAX_BEACON_EVENTS);
  });

  test("the caps are the numbers the client and the endpoints agree on", () => {
    // Literals, not the constants themselves: a fixture built from a cap moves with it, so the
    // value stays free. These bound an unauthenticated public write, and the navigation body is
    // deliberately far tighter because it is three uuids rather than a batch.
    expect(MAX_BEACON_EVENTS).toBe(50);
    expect(MAX_BEACON_BYTES).toBe(16_384);
    expect(MAX_NAVIGATION_BYTES).toBe(1024);
  });
});

describe("readCappedBody", () => {
  /** A body that arrives in pieces and declares no length, as a chunked request does. */
  function streamed(chunks: string[]): Request {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    // duplex is required for a streaming body and is missing from the DOM lib types.
    const init = { method: "POST", body: stream, duplex: "half" } as RequestInit;
    return new Request("https://docolin.com/api/e", init);
  }

  test("reads a body within the cap", async () => {
    expect(await readCappedBody(streamed(["a", "bc"]), 16)).toEqual({ body: "abc" });
    expect(await readCappedBody(streamed([]), 16)).toEqual({ body: "" });
    expect(await readCappedBody(new Request("https://docolin.com/api/e"), 16)).toEqual({
      body: "",
    });
  });

  test("accepts a body of exactly the cap", async () => {
    expect(await readCappedBody(streamed(["x".repeat(16)]), 16)).toEqual({ body: "x".repeat(16) });
    expect(await readCappedBody(streamed(["x".repeat(17)]), 16)).toEqual({ status: 413 });
  });

  test("checks a declared length before reading, and at the cap rather than under it", async () => {
    // A real sendBeacon POST declares content-length, which the streamed fixtures above never do,
    // so the pre-check that decides whether such a request is read at all had no coverage in
    // either direction. Off by one there rejects a body of exactly the documented maximum.
    // Set explicitly: constructing a Request with a string body does not populate
    // content-length, so a fixture that merely passes a body exercises the streaming counter
    // again rather than the pre-check.
    const declared = (body: string): Request =>
      new Request("https://docolin.com/api/e", {
        method: "POST",
        body,
        headers: { "content-length": String(body.length) },
      });

    expect(await readCappedBody(declared("x".repeat(16)), 16)).toEqual({ body: "x".repeat(16) });
    expect(await readCappedBody(declared("x".repeat(17)), 16)).toEqual({ status: 413 });
  });

  test("decodes a character split across two chunks", async () => {
    // One decode at the end, not one per chunk: a per-chunk decode would turn the halves of this
    // 4-byte character into two replacement characters.
    const bytes = new TextEncoder().encode("🐧");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 2));
        controller.enqueue(bytes.slice(2));
        controller.close();
      },
    });
    const init = { method: "POST", body: stream, duplex: "half" } as RequestInit;

    expect(await readCappedBody(new Request("https://docolin.com/api/e", init), 16)).toEqual({
      body: "🐧",
    });
  });

  test("refuses an undeclared body that exceeds the cap while it is still arriving", async () => {
    // A chunked request declares no content-length, so nothing is refused before the read.
    expect(await readCappedBody(streamed(["x".repeat(64), "x".repeat(64)]), 32)).toEqual({
      status: 413,
    });
  });

  test("counts bytes rather than characters", async () => {
    // Three characters, twelve bytes: the cap protects memory, so bytes are what it counts.
    expect(await readCappedBody(streamed(["🐧🐧🐧"]), 8)).toEqual({ status: 413 });
  });
});
