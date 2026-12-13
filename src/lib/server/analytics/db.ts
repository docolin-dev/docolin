import { Pool, type PoolClient } from "@neondatabase/serverless";
import { drizzle, type NeonDatabase } from "drizzle-orm/neon-serverless";
import * as schema from "../db/schema";
import type { DatabaseTarget } from "./db-target";

export interface Target extends DatabaseTarget {
  targetId: string;
  activeGeneration?: string | null;
  generationStartDay?: string | null;
}
export type Tx = NeonDatabase<typeof schema>;
export class Timeout extends Error {}
export class Retry extends Error {}
export class CommitUnknown extends Error {}
export async function bounded<T>(
  deadline: number,
  fn: () => Promise<T>,
  TimeoutError: typeof Timeout = Timeout,
): Promise<T> {
  const left = deadline - Date.now();
  if (left <= 0) throw new TimeoutError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new TimeoutError());
        }, left);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function checked<T>(
  target: Target,
  mode: "read" | "frontier" | "pango" | "operator",
  fn: (tx: Tx) => Promise<T>,
  prepare?: (tx: Tx) => Promise<void>,
): Promise<T> {
  const pool = new Pool({
    connectionString: target.verifiedDatabaseUrl,
    connectionTimeoutMillis: 5000,
    max: 1,
  });
  // The driver also emits asynchronous socket errors outside the query
  // promise. Handle both owners, including the brief idle period on release.
  pool.on("error", () => {
    console.error("analytics_pool_disconnected");
  });
  let client: PoolClient | undefined,
    closed = false;
  const isClosed = (): boolean => closed;
  function release(destroy: boolean): void {
    if (isClosed()) return;
    closed = true;
    client?.release(destroy);
  }
  const seconds = mode === "read" ? 5 : mode === "frontier" ? 20 : 15;
  try {
    return await bounded(Date.now() + seconds * 1000 + 2000, async () => {
      const connection = await pool.connect();
      // Query rejection still controls rollback and unknown commit outcomes.
      connection.on("error", () => {
        console.error("analytics_client_disconnected");
      });
      if (isClosed()) {
        connection.release(true);
        throw new Timeout();
      }
      client = connection;
      // One round trip for setup. Acquire the lock separately, then verify the
      // target in a fresh READ COMMITTED snapshot after any lock wait.
      await connection.query(
        [
          "BEGIN ISOLATION LEVEL READ COMMITTED" + (mode === "read" ? " READ ONLY" : ""),
          ...(prepare ? ["SET LOCAL work_mem='32MB'"] : []),
          "SET LOCAL lock_timeout = '5s'",
          "SET LOCAL statement_timeout = '" + (mode === "read" ? "5" : "10") + "s'",
          "SET LOCAL transaction_timeout = '" + String(seconds) + "s'",
        ].join("; "),
      );
      const tx = drizzle(connection, { schema });
      const verify = async (): Promise<void> => {
        const result = await connection.query<{ db: string; marker: string | null }>(
          "SELECT current_database() AS db,(SELECT value FROM public.meta WHERE key='db_target_id') AS marker",
        );
        if (result.rows[0].db !== target.databaseName || result.rows[0].marker !== target.targetId)
          throw Error("Analytics target mismatch");
      };
      try {
        if (prepare) {
          await verify();
          // Only promotions take this lock, always before analytics_frontier.
          // A manual retry should yield instead of racing bulk inserts.
          const attempt = await connection.query<{ acquired: boolean }>(
            "SELECT pg_try_advisory_xact_lock(hashtext('analytics_promote')) AS acquired",
          );
          if (!attempt.rows[0].acquired) throw new Retry();
          await prepare(tx);
        }
        if (mode !== "read")
          await connection.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
            mode === "pango" ? "pango_history_daily" : "analytics_frontier",
          ]);
        await verify();
        const value = await fn(tx);
        if (isClosed()) throw new Timeout();
        try {
          await connection.query("COMMIT");
        } catch (cause) {
          // The server may already have committed. Never replay additive
          // bookkeeping or send more commands on this connection.
          release(true);
          throw new CommitUnknown("Commit result unavailable", { cause });
        }
        release(false);
        return value;
      } catch (error) {
        if (!isClosed()) {
          try {
            await connection.query("ROLLBACK");
            release(false);
          } catch {
            release(true);
          }
        }
        throw error;
      }
    });
  } finally {
    release(true);
    void pool.end().catch(() => undefined);
  }
}
export function withBoundedAnalyticsTx<T>(
  target: Target,
  fn: (tx: Tx) => Promise<T>,
  mode: "frontier" | "operator" | "pango" = "frontier",
): Promise<T> {
  return checked(target, mode, fn);
}
export function withBoundedAnalyticsRead<T>(
  target: Target,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return checked(target, "read", fn);
}

// Build the large day delta privately, then publish only after fresh
// READ COMMITTED checks under the frontier lock on this same connection.
export function withBoundedPromotion<T>(
  target: Target,
  prepare: (tx: Tx) => Promise<() => Promise<T>>,
): Promise<T> {
  let finalize: (() => Promise<T>) | undefined;
  return checked(
    target,
    "frontier",
    () => {
      if (!finalize) throw Error("Missing settlement validation");
      return finalize();
    },
    async (tx) => {
      finalize = await prepare(tx);
    },
  );
}
