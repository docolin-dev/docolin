import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle, type NeonDatabase } from "drizzle-orm/neon-serverless";
import { Pool, neon, neonConfig, types, type CustomTypesConfig } from "@neondatabase/serverless";
import ws from "ws";
import { AsyncLocalStorage } from "node:async_hooks";
import { requireEnv } from "$lib/server/env";
import * as schema from "./schema";

// Route single-statement Pool.query() calls over Neon's stateless HTTP /sql
// endpoint instead of opening a fresh WebSocket per request. On Cloudflare
// Workers, each request gets a brand-new Pool, so WebSocket setup paid 5-6
// sequential RTTs (TCP + TLS + WS upgrade + PG startup + SCRAM) before the
// first query could even run, and Promise.all opened additional WebSockets.
// Interactive db.transaction() calls still use Pool.connect() over WebSocket.
neonConfig.poolQueryViaFetch = true;

// Only needed on Node < 22 where global WebSocket is absent. Leaving it unset
// on Cloudflare Workers, Bun, and Node 22+ lets Neon use the native WebSocket.
if (typeof globalThis.WebSocket === "undefined") {
  neonConfig.webSocketConstructor = ws;
}

type Db = NeonDatabase<typeof schema>;

// Matches drizzle-orm/neon-serverless's rawQueryConfig type overrides so
// executeWithSessionSetting returns identical driver values to tx.execute().
const PASSTHROUGH_TYPE_OIDS = new Set<number>([
  types.builtins.TIMESTAMPTZ,
  types.builtins.TIMESTAMP,
  types.builtins.DATE,
  types.builtins.INTERVAL,
  1231,
  1115,
  1185,
  1187,
  1182,
]);

const RAW_TYPES: CustomTypesConfig = {
  getTypeParser(typeId, format) {
    if (PASSTHROUGH_TYPE_OIDS.has(typeId)) {
      return (val: string) => val;
    }
    return types.getTypeParser(typeId, format) as (val: string) => unknown;
  },
};

const dialect = new PgDialect();

// Internal symbol attached to handles created by createRequestDb() so
// executeWithSessionSetting can obtain the request's connection string for a
// single-RTT HTTP transaction without changing the public Db type.
const HTTP_BATCH_URL = Symbol("httpBatchUrl");

type RequestDbHandle = Db & { [HTTP_BATCH_URL]?: () => string };

// On Cloudflare a Neon WebSocket connection is request-scoped: an I/O object
// created in one request can't be used by another ("Cannot perform I/O on behalf
// of a different request"). So each request gets its own lazy pool + drizzle
// handle, held in async-local storage; hooks.server.ts binds one per request.
// The exported `db` proxies to the current request's handle, so call sites stay
// unchanged while zero-DB routes pay no DB setup cost at all.
const store = new AsyncLocalStorage<RequestDbHandle>();

/** Opens a lazy per-request pool + drizzle handle. Caller may close() if used. */
export function createRequestDb(
  getConnectionString: () => string = () => requireEnv("DATABASE_URL"),
): {
  db: Db;
  close: () => Promise<void>;
} {
  let pool: Pool | null = null;
  let instance: Db | null = null;

  function resolveInstance(): Db {
    if (instance === null) {
      pool = new Pool({ connectionString: getConnectionString() });
      instance = drizzle(pool, { schema });
    }
    return instance;
  }

  const handle = new Proxy({} as RequestDbHandle, {
    get(_target, prop) {
      if (prop === HTTP_BATCH_URL) {
        return getConnectionString;
      }
      const current = resolveInstance();
      const value = Reflect.get(current, prop, current) as unknown;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- forwards arbitrary drizzle members from the lazy per-request handle
      return typeof value === "function" ? value.bind(current) : value;
    },
  });

  return {
    db: handle,
    close: () => (pool === null ? Promise.resolve() : pool.end()),
  };
}

/** Runs `fn` with the ambient `db` bound to this request's handle. */
export function runWithDb<T>(handle: Db, fn: () => T): T {
  return store.run(handle, fn);
}

/** Runs a transaction-scoped setting (e.g. `SET LOCAL hnsw.ef_search = ...`)
 *  and a query together in one transaction. Uses Neon's non-interactive HTTP
 *  transaction (1 RTT, no WebSocket handshake) when running under a standard
 *  request handle with poolQueryViaFetch enabled; falls back to an interactive
 *  `db.transaction` otherwise (e.g. custom test handles). */
export async function executeWithSessionSetting(
  setting: SQL,
  query: SQL,
): Promise<{ rows: Record<string, unknown>[] }> {
  const current = store.getStore();
  if (current === undefined) {
    throw new Error("db accessed outside of a request context");
  }

  const getUrl = current[HTTP_BATCH_URL];
  if (neonConfig.poolQueryViaFetch && getUrl !== undefined) {
    const client = neon(getUrl(), { arrayMode: false, fullResults: true });
    const settingBuilt = dialect.sqlToQuery(setting);
    const queryBuilt = dialect.sqlToQuery(query);
    const opts = { types: RAW_TYPES };
    const [, result] = await client.transaction([
      client.query(settingBuilt.sql, settingBuilt.params, opts),
      client.query(queryBuilt.sql, queryBuilt.params, opts),
    ]);
    return result;
  }

  return current.transaction(async (tx) => {
    await tx.execute(setting);
    return tx.execute(query);
  });
}

export const db = new Proxy({} as Db, {
  get(_target, prop) {
    const current = store.getStore();
    if (current === undefined) {
      throw new Error("db accessed outside of a request context");
    }
    const value = Reflect.get(current, prop, current) as unknown;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- forwards arbitrary drizzle members from the per-request handle
    return typeof value === "function" ? value.bind(current) : value;
  },
});

export { withBoundedAnalyticsTx, withBoundedAnalyticsRead } from "../analytics/db";

export async function executeHttpBatch(queries: SQL[]): Promise<Record<string, unknown>[][]> {
  const current = store.getStore();
  if (!current) throw Error("db accessed outside of a request context");
  if (!queries.length) return [];
  const getUrl = current[HTTP_BATCH_URL];
  if (neonConfig.poolQueryViaFetch && getUrl) {
    const client = neon(getUrl(), { arrayMode: false, fullResults: true });
    const prepared = queries.map((query) => {
      const built = dialect.sqlToQuery(query);
      return client.query(built.sql, built.params, { types: RAW_TYPES });
    });
    const results = await client.transaction(prepared, {
      isolationLevel: "RepeatableRead",
      readOnly: true,
    });
    return results.map((result) => result.rows);
  }
  return current.transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    const results: Record<string, unknown>[][] = [];
    for (const query of queries) results.push((await tx.execute(query)).rows);
    return results;
  });
}
