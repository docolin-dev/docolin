import {
  bigint,
  customType,
  date,
  index,
  integer,
  pgTable,
  smallint,
  text,
} from "drizzle-orm/pg-core";
import { HLL_TYPMOD } from "$lib/analytics/hll";

// ANALYTICS STORAGE.
//
// These tables are NOT managed by `drizzle-kit generate`. Three of them are declared
// `PARTITION BY RANGE`, which drizzle-kit cannot emit, and the `hll` columns carry a type
// modifier drizzle-kit would drop. So their DDL of record is the hand-authored analytics
// migrations under drizzle/, as a set rather than any one of them, and this file is deliberately
// NOT re-exported from schema/index.ts, so a future `db:generate` never diffs it and never tries
// to recreate them without partitioning.
//
// The definitions below exist so application code can query these tables through the typed query
// builder, and must be kept in step with the migrations by hand; the migration wins on any
// disagreement. The two monthly unions (doco_uniques_monthly, site_uniques_monthly) are absent on
// purpose: every statement that touches them is raw SQL naming the table, so a declaration here
// would be a second copy of the migration that nothing reads. The hll-heavy writes (hll_add_agg,
// hll_union_agg) are raw SQL in the rollup, since the query builder cannot express them.

/**
 * Postgres `hll` (postgresql-hll) with docolin's permanent parameters baked into the type. Why
 * those four numbers cannot change, and why `expthresh 0` in particular is load-bearing, is in
 * `$lib/analytics/hll`, which owns them.
 *
 * The wire value is postgresql-hll's own binary encoding; application code reads cardinality
 * via `hll_cardinality(sketch)` rather than the raw column, so the driver representation
 * (a hex string) is rarely material.
 */
const hll = customType<{ data: string; driverData: string }>({
  dataType() {
    return HLL_TYPMOD;
  },
});

/** Discriminator for `analytics_counters.subject_type` / `stats_total.subject_type`. */
export type StatsSubjectType = "doco" | "project" | "kind" | "site";

/**
 * Per-day event counters, the long-format store every counted metric rolls up into. One row
 * per (subject, day, metric, bucket); `n` is the count. `subject_type` plus `subject_id`
 * addresses a doco, project, kind, or the site as a whole (empty id). `bucket` carries whatever
 * facet its metric splits on, a version, a country, a referrer host, a band or a label, and ""
 * when the metric has none.
 *
 * PARTITION BY RANGE (day), monthly, so ageing out old data is a partition drop rather than a
 * mass delete. The partition key `day` is part of the primary key, as Postgres requires.
 */
export const analyticsCounters = pgTable(
  "analytics_counters",
  {
    subjectType: text("subject_type").notNull().$type<StatsSubjectType>(),
    subjectId: text("subject_id").notNull().default(""),
    day: date("day").notNull(),
    metric: text("metric").notNull(),
    bucket: text("bucket").notNull().default(""),
    n: bigint("n", { mode: "number" }).notNull(),
  },
  (t) => [
    // Append-only and time-ordered: BRIN tracks the day range per block at a fraction of a
    // btree's size, which is exactly the shape it is built for.
    index("analytics_counters_day_brin").using("brin", t.day),
    index("analytics_counters_subject_idx").on(t.subjectType, t.subjectId, t.metric),
  ],
);

/**
 * All-time totals: `analytics_counters` collapsed over `day`. The cheap read path for "how
 * many reads has this doco ever had", so a per-request query never scans the daily history.
 * Same shape minus the day, maintained by the rollup.
 */
export const statsTotal = pgTable(
  "stats_total",
  {
    subjectType: text("subject_type").notNull().$type<StatsSubjectType>(),
    subjectId: text("subject_id").notNull().default(""),
    metric: text("metric").notNull(),
    bucket: text("bucket").notNull().default(""),
    n: bigint("n", { mode: "number" }).notNull(),
  },
  // No secondary index: every lookup is by subject, which the primary key already leads with.
);

/**
 * One unique-reader sketch per doco per day. Built by the rollup from the register/rank
 * observations WAE holds, never from a stored hash. Unions losslessly, so any window inside
 * the salt epoch is an exact merge of daily sketches.
 *
 * PARTITION BY RANGE (day), monthly; daily sketches age out while the monthly unions below
 * are kept forever.
 */
export const docoUniquesDaily = pgTable(
  "doco_uniques_daily",
  {
    docoId: text("doco_id").notNull(),
    day: date("day").notNull(),
    sketchVersion: smallint("sketch_version").notNull().default(1),
    sketch: hll("sketch").notNull(),
  },
  (t) => [index("doco_uniques_daily_day_brin").using("brin", t.day)],
);

/**
 * Per-version daily unique-reader sketches for the version activity chart. A reader can request
 * more than one version in a day, so these sketches are independent breakdowns and must never be
 * summed into the doco-wide unique total.
 */
export const docoVersionUniquesDaily = pgTable(
  "doco_version_uniques_daily",
  {
    docoId: text("doco_id").notNull(),
    versionId: text("version_id").notNull(),
    day: date("day").notNull(),
    sketchVersion: smallint("sketch_version").notNull().default(1),
    sketch: hll("sketch").notNull(),
  },
  (t) => [
    index("doco_version_uniques_daily_subject_idx").on(t.docoId, t.day),
    index("doco_version_uniques_daily_day_brin").using("brin", t.day),
  ],
);

/** Site-wide unique-reader sketch per day. One row per day per sketch version; not partitioned. */
export const siteUniquesDaily = pgTable("site_uniques_daily", {
  day: date("day").notNull(),
  sketchVersion: smallint("sketch_version").notNull().default(1),
  sketch: hll("sketch").notNull(),
});

/**
 * Per-project daily unique-reader sketch. Its own HMAC domain (tagged "project"), so it is a
 * true per-project unique count, not a union of the project's docos' sketches, which would
 * overcount a reader who read more than one doco. Low volume (one row per project per day), so
 * it is not partitioned.
 */
export const projectUniquesDaily = pgTable(
  "project_uniques_daily",
  {
    projectId: text("project_id").notNull(),
    day: date("day").notNull(),
    sketchVersion: smallint("sketch_version").notNull().default(1),
    sketch: hll("sketch").notNull(),
  },
  // By day, not by project: the primary key already leads with the project, while the rollup and
  // the export both ask for a whole day across all projects, and this table is never partitioned.
  (t) => [index("project_uniques_daily_day_idx").on(t.day)],
);

/**
 * A sparse snapshot of a version's Pango score over time, so the reader and the author can
 * see a score trajectory rather than only its current value. Written by the recompute cron
 * only when the score or the stamp count actually changes, so most versions on most days
 * have no row. `score` is null while the version is below the verification gate
 * ("not verified yet").
 */
export const pangoHistory = pgTable(
  "pango_history",
  {
    versionId: text("version_id").notNull(),
    day: date("day").notNull(),
    score: integer("score"),
    stampCount: integer("stamp_count").notNull().default(0),
  },
  // By day, for the export's whole-day read. Lookups by version are served by the primary key.
  (t) => [index("pango_history_day_idx").on(t.day)],
);

// sketch_version is in every uniques key so a future hll-parameter change stores a new-version
// sketch beside the old one; cross-parameter unions error, so versions must coexist, not merge.
//
// The composite primary keys live only in the migration, so queries must not rely on a
// Drizzle-declared PK for these tables.
