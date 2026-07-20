import { describe, expect, test } from "bun:test";
import {
  beaconBatchDataPoints,
  beaconDataPoint,
  MAX_BEACON_EVENTS,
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
    expect(point?.blobs[12]).toBe(VERSION_ID);
  });

  test("keeps only the host of a contribution target", () => {
    const point = beaconDataPoint({
      event: "page_edit",
      docoId: DOCO_ID,
      url: "https://github.example/example/project/edit/main/secret?token=nope",
    });
    expect(point?.blobs[8]).toBe("github.example");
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

  test("rejects an oversized batch", () => {
    expect(
      beaconBatchDataPoints(
        Array.from({ length: MAX_BEACON_EVENTS + 1 }, () => ({ event: "read", docoId: DOCO_ID })),
      ),
    ).toEqual([]);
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
