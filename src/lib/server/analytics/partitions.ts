import { sql } from "drizzle-orm";
import { db } from "$lib/server/db";
import {
  isoDay,
  monthStart,
  monthSuffix,
  retentionCutoff,
  upperBoundOf,
} from "$lib/analytics/partition-util";

// Monthly-partition maintenance for the partitioned analytics tables. Postgres does not
// create range partitions on demand, so the rollup cron calls `ensureMonthlyPartitions` each
// run to guarantee the current and next month exist before anything is written, and
// `dropAgedPartitions` to retire old months as an O(1) partition drop.
//
// A DEFAULT partition on each parent is the safety net: a row for a month whose partition was
// somehow not created still lands somewhere rather than erroring a write. `partitionGaps`
// surfaces anything sitting in DEFAULT so a monitoring check can catch a missed month before
// it complicates a future drop.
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
 * Creates the partitions for the current month and the next `monthsAhead` months on every
 * partitioned parent, if they do not already exist. Idempotent, so the cron can call it
 * every tick.
 *
 * Staying ahead matters: if a day's rows land in the DEFAULT partition because its month
 * partition did not yet exist, creating that month afterward FAILS, since Postgres will not
 * split populated default rows out. `partitionGaps` is the tripwire.
 */
export async function ensureMonthlyPartitions(now: Date, monthsAhead = 2): Promise<void> {
  for (const table of PARTITIONED_TABLES) {
    for (let offset = 0; offset <= monthsAhead; offset += 1) {
      const start = monthStart(now, offset);
      const end = monthStart(now, offset + 1);
      const child = `${table}_${monthSuffix(start)}`;
      // sql.raw for the identifiers and the FOR VALUES literals: they are derived only from the
      // fixed table allowlist and computed UTC dates, never from user input.
      await db.execute(
        sql.raw(
          `CREATE TABLE IF NOT EXISTS "public"."${child}" PARTITION OF "public"."${table}" ` +
            `FOR VALUES FROM ('${isoDay(start)}') TO ('${isoDay(end)}')`,
        ),
      );
    }
  }
}

/**
 * Drops month partitions whose entire range ends at or before `retainMonths` months before the
 * start of `now`'s month. Reads bounds from the catalog rather than reconstructing names, so it
 * never drops a partition that still holds an in-range day, and never touches the (unbounded)
 * DEFAULT partition. Returns the dropped `schema.name` identifiers.
 */
export async function dropAgedPartitions(now: Date, retainMonths: number): Promise<string[]> {
  const cutoffIso = retentionCutoff(now, retainMonths);
  const dropped: string[] = [];

  for (const table of PARTITIONED_TABLES) {
    for (const child of await childPartitions(table)) {
      const upper = upperBoundOf(child.bound);
      // The DEFAULT partition's bound is the literal "DEFAULT", which has no upper day, so
      // upperBoundOf returns null and it is skipped. A month partition is safe to drop only
      // once its exclusive upper bound is at or before the cutoff.
      if (upper === null || upper > cutoffIso) continue;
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

/** How many rows have fallen into a parent's DEFAULT partition, per table. Empty is healthy. */
export async function partitionGaps(): Promise<Record<PartitionedTable, number>> {
  const gaps = {} as Record<PartitionedTable, number>;
  for (const table of PARTITIONED_TABLES) {
    const result = await db.execute(
      sql.raw(`SELECT count(*)::int AS count FROM "public"."${table}_default"`),
    );
    const rows = result.rows as { count: number }[];
    gaps[table] = rows[0]?.count ?? 0;
  }
  return gaps;
}
