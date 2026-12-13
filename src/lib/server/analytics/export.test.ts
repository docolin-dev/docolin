import { test, expect, mock, spyOn } from "bun:test";
import type { RequestEvent } from "@sveltejs/kit";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import * as targets from "./db-target";
import * as db from "./db";

test("a withdrawal survives competing replacements, lost responses and failed purges", async () => {
  const origin = "https://app.invalid",
    pin = "b".repeat(64),
    day = "2025-01-01";
  const env = {
    CANONICAL_ANALYTICS_ORIGIN: origin,
    CRON_SECRET: "test",
    ANALYTICS_DO_INSTANCE: "test",
    ANALYTICS_DB_TARGET_ID: "test",
    DATABASE_URL: "postgresql://test@offline.invalid/test",
    ANALYTICS_EXPORT_ENABLED: "true",
    R2_PUBLIC_BASE: "https://media.docolin.com",
  };
  void mock.module("$env/dynamic/private", () => ({ env }));
  const cache = await import("../../sync/cache-purge");
  const { exportDay } = await import("./export");
  const verify = spyOn(targets, "assertAnalyticsDbTarget").mockResolvedValue({
    databaseName: "test",
    canonicalEndpointHost: "offline.invalid",
    effectivePort: "5432",
    verifiedDatabaseUrl: env.DATABASE_URL,
    objectId: pin,
    activeGeneration: "test",
    generationStartDay: day,
  });
  let pending: unknown = null,
    failRead = false,
    race = false,
    drop = false,
    miss = false,
    purgeOk = true;
  const original = "a".repeat(32),
    competitor = "b".repeat(32);
  let current = { etag: original, customMetadata: { revision: "initial" } };
  const tx = {
    execute(query: SQL) {
      const { sql, params } = new PgDialect().sqlToQuery(query);
      if (sql.includes("insert into meta")) {
        if (race) current = { etag: competitor, customMetadata: { revision: crypto.randomUUID() } };
        pending ??= params[1];
        return { rows: pending === params[1] ? [{}] : [] };
      }
      if (sql.includes("delete from meta")) {
        if (pending === params[1]) pending = null;
        return { rows: [] };
      }
      if (failRead) throw Error("read failed");
      return { rows: [{ payload: "{}" }] };
    },
  } as unknown as db.Tx;
  const write = spyOn(db, "withBoundedAnalyticsTx").mockImplementation((_target, fn) => fn(tx));
  const read = spyOn(db, "withBoundedAnalyticsRead").mockImplementation((_target, fn) => fn(tx));
  const purge = spyOn(cache, "purgeCacheUrls").mockImplementation(() => Promise.resolve(purgeOk));
  const put = mock(
    (
      _key: string,
      _data: string,
      options: { onlyIf: { etagMatches: string }; customMetadata: { revision: string } },
    ) => {
      if (miss)
        current = { etag: "c".repeat(32), customMetadata: { revision: crypto.randomUUID() } };
      if (options.onlyIf.etagMatches !== current.etag) return null;
      current = { etag: "d".repeat(32), customMetadata: options.customMetadata };
      if (drop) throw Error("response lost");
      return current;
    },
  );
  const send = (revision: string, oldEtag: string): Promise<Response> =>
    exportDay({
      request: new Request(origin, {
        method: "POST",
        headers: { authorization: "Bearer test" },
        body: JSON.stringify({ day, revision, oldEtag }),
      }),
      platform: {
        env: {
          ANALYTICS_ACCUMULATOR: { idFromName: () => pin, get: () => ({}) },
          MEDIA_BUCKET: { head: () => current, put },
        },
      },
    } as unknown as RequestEvent);
  try {
    for (const invalid of ["a".repeat(15), "a".repeat(101), "g".repeat(32), "a".repeat(31) + " "])
      expect((await send(crypto.randomUUID(), invalid)).status).toBe(400);
    // Valid but stale ETags reach the conditional write check.
    for (const stale of ["ABcd09-".repeat(2) + "ef", "A".repeat(100)])
      expect((await send(crypto.randomUUID(), stale)).status).toBe(409);
    race = true;
    expect((await send(crypto.randomUUID(), original)).status).toBe(409);
    expect(pending).toBeNull();
    expect(put).not.toHaveBeenCalled();
    race = false;
    failRead = true;
    expect((await send(crypto.randomUUID(), competitor)).status).toBe(503);
    expect(pending).toBeNull();
    failRead = false;
    miss = true;
    expect((await send(crypto.randomUUID(), competitor)).status).toBe(409);
    expect(pending).toBeNull();
    miss = false;
    const before = current.etag,
      revision = crypto.randomUUID();
    drop = true;
    expect((await send(revision, before)).status).toBe(503);
    expect(pending).toBeTruthy();
    expect(await (await send(crypto.randomUUID(), current.etag)).json()).toMatchObject({
      code: "purge_pending",
    });
    drop = false;
    purgeOk = false;
    expect((await send(revision, before)).status).toBe(503);
    expect(pending).toBeTruthy();
    purgeOk = true;
    expect((await send(revision, before)).status).toBe(200);
    expect(pending).toBeNull();
    expect(put).toHaveBeenCalledTimes(2);
    expect(purge).toHaveBeenLastCalledWith([
      "https://media.docolin.com/analytics/v1/" + day + ".json",
    ]);
  } finally {
    verify.mockRestore();
    read.mockRestore();
    write.mockRestore();
    purge.mockRestore();
  }
});
