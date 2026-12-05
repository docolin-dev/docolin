import { afterEach, describe, expect, it, mock } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import { neonConfig, types } from "@neondatabase/serverless";

void mock.module("$env/dynamic/private", () => ({ env: {} }));

const { createRequestDb, executeWithSessionSetting, runWithDb } = await import("./index");

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const originalFetchFunction = neonConfig.fetchFunction as FetchFn | undefined;

afterEach(() => {
  neonConfig.fetchFunction = originalFetchFunction;
});

describe("neon request db configuration", () => {
  it("routes single-statement pool queries over HTTP fetch", () => {
    expect(neonConfig.poolQueryViaFetch).toBe(true);
  });

  it("defers pool creation until a db member is accessed", async () => {
    let calls = 0;
    const handle = createRequestDb(() => {
      calls += 1;
      return "postgresql://user:pass@example.neon.tech/db";
    });

    expect(calls).toBe(0);
    await handle.close();
    expect(calls).toBe(0);
  });

  it("creates the pool lazily on first property access", async () => {
    let calls = 0;
    const handle = createRequestDb(() => {
      calls += 1;
      return "postgresql://user:pass@example.neon.tech/db";
    });

    expect(typeof handle.db.select).toBe("function");
    expect(calls).toBe(1);
    await handle.close();
  });
});

describe("executeWithSessionSetting", () => {
  it("throws when called outside a runWithDb context", async () => {
    let caught: unknown = null;
    await executeWithSessionSetting(sql`SET LOCAL hnsw.ef_search = 100`, sql`SELECT 1`).catch(
      (err: unknown) => {
        caught = err;
      },
    );
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("db accessed outside of a request context");
  });

  it("batches setting and query in one Neon HTTP transaction with RAW_TYPES parsing and no Pool", async () => {
    const requests: { url: string; method: string; body: unknown }[] = [];
    const fetchStub: FetchFn = (input, init) => {
      requests.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        method: init?.method ?? "GET",
        body: JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
      });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            results: [
              { fields: [], rows: [], rowCount: 0, command: "SET" },
              {
                fields: [
                  { name: "publishedAt", dataTypeID: types.builtins.TIMESTAMPTZ },
                  { name: "day", dataTypeID: types.builtins.DATE },
                  { name: "score", dataTypeID: types.builtins.INT4 },
                  { name: "rank", dataTypeID: types.builtins.FLOAT8 },
                  { name: "tags", dataTypeID: 1009 },
                  { name: "missing", dataTypeID: types.builtins.TEXT },
                ],
                rows: [
                  ["2026-12-05 06:00:00+00", "2026-12-05", "92", "0.75", "{linux,fedora}", null],
                ],
                rowCount: 1,
                command: "SELECT",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    };
    neonConfig.fetchFunction = fetchStub;

    let urlCalls = 0;
    const handle = createRequestDb(() => {
      urlCalls += 1;
      return "postgresql://user:pass@example.neon.tech/db";
    });

    const result = await runWithDb(handle.db, () =>
      executeWithSessionSetting(
        sql`SET LOCAL hnsw.ef_search = 100`,
        sql`SELECT ${42} AS score, ${"hello"} AS tag`,
      ),
    );
    await handle.close();

    // Only the HTTP batch read the connection string (Pool was never instantiated).
    expect(urlCalls).toBe(1);
    expect(requests.length).toBe(1);
    expect(requests[0].method).toBe("POST");
    expect(requests[0].body).toEqual({
      queries: [
        { query: "SET LOCAL hnsw.ef_search = 100", params: [] },
        { query: "SELECT $1 AS score, $2 AS tag", params: ["42", "hello"] },
      ],
    });
    expect(result.rows).toEqual([
      {
        publishedAt: "2026-12-05 06:00:00+00",
        day: "2026-12-05",
        score: 92,
        rank: 0.75,
        tags: ["linux", "fedora"],
        missing: null,
      },
    ]);
  });

  it("falls back to interactive tx.execute on non-request handles and returns query result", async () => {
    const executed: SQL[] = [];
    const expected = { rows: [{ ok: true }] };
    const fakeDb = {
      transaction: async <T>(fn: (tx: { execute: (q: SQL) => Promise<unknown> }) => Promise<T>) =>
        fn({
          execute: (q: SQL) => {
            executed.push(q);
            return Promise.resolve(executed.length === 1 ? { rows: [] } : expected);
          },
        }),
    };

    const setting = sql`SET LOCAL hnsw.ef_search = 100`;
    const query = sql`SELECT 1 AS ok`;
    const result = await runWithDb(fakeDb as unknown as Parameters<typeof runWithDb>[0], () =>
      executeWithSessionSetting(setting, query),
    );

    expect(executed).toEqual([setting, query]);
    expect(result).toEqual(expected);
  });
});
