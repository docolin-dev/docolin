import { sql } from "drizzle-orm";
import { db } from "$lib/server/db";
import {
  isDroppablePartition,
  isoDay,
  monthStart,
  monthSuffix,
  partitionMonths,
  retentionCutoff,
} from "$lib/analytics/partition-util";

// Monthly-partition maintenance for the partitioned analytics tables. Postgres does not
// create range partitions on demand, so the rollup cron calls `ensureMonthlyPartitions` each
// run to guarantee the current and next month exist before anything is written, and
// `dropAgedPartitions` to retire old months as an O(1) partition drop.
//
// There is deliberately NO DEFAULT partition. One would catch a row whose month is missing, and
// that is the trap rather than the net: Postgres cannot then prove no existing row belongs to the
// new range, so every later CREATE for that month fails permanently and those rows sit outside
// retention forever. Raising instead rolls the day back untouched, and the next run creates the
// month with nothing in the way. See migration 0036.
//
// Everything here operates in the `public` schema, explicitly. The parent lookup, the child
// list, and every DROP are pinned to public so a same-named table in another schema can never
// be discovered or dropped by mistake, which matters because this module issues DROP TABLE.

/** The parents that are `PARTITION BY RANGE (day)`. */
const PARTITIONED_TABLES = [
  "analytics_counters",
  "doco_uniques_daily",
  "doco_version_uniques_daily",
] as const;

type PartitionedTable = (typeof PARTITIONED_TABLES)[number];

/** A child partition as the catalog reports it: schema-qualified so a DROP is unambiguous. */
interface ChildPartition {
  schema: string;
  name: string;
  bound: string | null;
}

/**
 * Creates the month partitions for `days` and for the next `monthsAhead` months on every
 * partitioned parent, if they do not already exist. Idempotent, so the cron can call it
 * every tick.
 *
 * `days` is the set the caller is about to write, not a guess from the clock. A rollup always
 * rewrites the last two completed days and can reach further back to close a gap, so it writes
 * into the previous month at the start of every month, and into an older one whenever the cursor
 * is stale. Months ahead are cheap insurance; the months about to be written are the requirement.
 *
 * Returns the first failure rather than throwing it, because one unpartitionable month must not
 * stop the days whose months are fine. A day whose own month is missing fails on its INSERT and
 * rolls back inside its own transaction, so it is retried next tick rather than half-written.
 */
export async function ensureMonthlyPartitions(
  now: Date,
  days: readonly string[],
  monthsAhead = 2,
): Promise<string | null> {
  let failure: string | null = null;
  for (const table of PARTITIONED_TABLES) {
    for (const start of partitionMonths(now, days, monthsAhead)) {
      const end = monthStart(start, 1);
      const child = `${table}_${monthSuffix(start)}`;
      try {
        // sql.raw for the identifiers and the FOR VALUES literals: they are derived only from the
        // fixed table allowlist and computed UTC dates, never from user input.
        await db.execute(
          sql.raw(
            `CREATE TABLE IF NOT EXISTS "public"."${child}" PARTITION OF "public"."${table}" ` +
              `FOR VALUES FROM ('${isoDay(start)}') TO ('${isoDay(end)}')`,
          ),
        );
      } catch (cause) {
        failure ??= `${child}: ${cause instanceof Error ? cause.message : String(cause)}`;
      }
    }
  }
  return failure;
}

/**
 * Drops month partitions whose entire range ends at or before `retainMonths` months before the
 * start of `now`'s month. Reads bounds from the catalog rather than reconstructing names, so it
 * never drops a partition that still holds an in-range day. Returns the dropped `schema.name`
 * identifiers.
 */
export async function dropAgedPartitions(now: Date, retainMonths: number): Promise<string[]> {
  const cutoffIso = retentionCutoff(now, retainMonths);
  const dropped: string[] = [];

  for (const table of PARTITIONED_TABLES) {
    for (const child of await childPartitions(table)) {
      if (!isDroppablePartition(child.bound, cutoffIso)) continue;
      await db.execute(sql.raw(`DROP TABLE IF EXISTS "${child.schema}"."${child.name}"`));
      dropped.push(`${child.schema}.${child.name}`);
    }
  }
  return dropped;
}

/** The child partitions of a `public` parent, each with its bound expression. */
async function childPartitions(table: PartitionedTable): Promise<ChildPartition[]> {
  const result = await db.execute(sql`
    SELECT cn.nspname AS schema,
           c.relname  AS name,
           pg_get_expr(c.relpartbound, c.oid) AS bound
    FROM pg_inherits i
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_namespace pn ON pn.oid = p.relnamespace
    JOIN pg_class c ON c.oid = i.inhrelid
    JOIN pg_namespace cn ON cn.oid = c.relnamespace
    WHERE p.relname = ${table} AND pn.nspname = 'public' AND cn.nspname = 'public'
  `);
  return result.rows as unknown as ChildPartition[];
}
