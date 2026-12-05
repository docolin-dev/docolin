import { afterEach, describe, expect, it, mock } from "bun:test";
import { neonConfig } from "@neondatabase/serverless";

void mock.module("$env/dynamic/private", () => ({ env: {} }));

const { createRequestDb, runWithDb } = await import("./db");
const { buildActivityMaps, excludeByDocoId, getBrowseFeed } = await import("./browse");

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const originalFetchFunction = neonConfig.fetchFunction as FetchFn | undefined;

afterEach(() => {
  neonConfig.fetchFunction = originalFetchFunction;
});

describe("buildActivityMaps", () => {
  it("splits combined 30-day rows into week and month maps without leaking zero-week entries", () => {
    const { week, month } = buildActivityMaps([
      { kind: "stamp", docoId: "a", monthCount: 5, weekCount: 2 },
      { kind: "stamp", docoId: "b", monthCount: 3, weekCount: 0 },
      { kind: "thread", docoId: "a", monthCount: 1, weekCount: 1 },
      { kind: "thread", docoId: "c", monthCount: 2, weekCount: 0 },
      { kind: "reply", docoId: "b", monthCount: 4, weekCount: 1 },
    ]);

    expect(week.get("a")).toEqual({ stamps: 2, threads: 1, replies: 0 });
    expect(week.get("b")).toEqual({ stamps: 0, threads: 0, replies: 1 });
    expect(week.has("c")).toBe(false);

    expect(month.get("a")).toEqual({ stamps: 5, threads: 1, replies: 0 });
    expect(month.get("b")).toEqual({ stamps: 3, threads: 0, replies: 4 });
    expect(month.get("c")).toEqual({ stamps: 0, threads: 2, replies: 0 });
  });
});

describe("excludeByDocoId", () => {
  it("preserves candidate order, skips excluded IDs, and caps at limit", () => {
    const candidates = [
      { docoId: "1", order: 1 },
      { docoId: "2", order: 2 },
      { docoId: "3", order: 3 },
      { docoId: "4", order: 4 },
      { docoId: "5", order: 5 },
    ];
    const result = excludeByDocoId(candidates, new Set(["2", "4"]), 2);
    expect(result.map((r) => r.docoId)).toEqual(["1", "3"]);
  });

  it("returns fewer than limit when remaining candidates run out", () => {
    const candidates = [{ docoId: "1" }, { docoId: "2" }];
    const result = excludeByDocoId(candidates, new Set(["1"]), 6);
    expect(result.map((r) => r.docoId)).toEqual(["2"]);
  });
});

describe("getBrowseFeed concurrency budget", () => {
  it("issues at most 4 DB fetches in Round Trip 1 so /browse stays within Workers 6-fetch limit", async () => {
    let fetchCount = 0;
    neonConfig.fetchFunction = () => {
      fetchCount += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ fields: [], rows: [], rowCount: 0, command: "SELECT" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, () => getBrowseFeed(new Date("2026-12-05T00:00:00Z")));
    await handle.close();

    // browse/+page.server.ts runs 2 sibling queries in parallel with getBrowseFeed(),
    // so Round Trip 1 here must use <= 4 fetches to keep total concurrency <= 6.
    expect(fetchCount).toBeLessThanOrEqual(4);
  });
});
