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
// modifier drizzle-kit would drop. So their DDL of record is a hand-authored custom
// migration (drizzle/NNNN_analytics.sql), and this file is deliberately NOT re-exported from
// schema/index.ts, so a future `db:generate` never diffs it and never tries to recreate them
// without partitioning.
//
// The definitions below exist so application code can query these tables through the typed
// query builder. They MUST be kept in step with the custom migration by hand; the migration
// wins on any disagreement. The hll-heavy writes (hll_add_agg, hll_union_agg) are raw SQL in
// the rollup, since the query builder cannot express them.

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

/**
 * Per-day event counters, the long-format store every counted metric rolls up into. One row
 * per (subject, day, metric, bucket); `n` is the count. `subject_type` plus `subject_id`
 * addresses a doco, project, kind, or the site as a whole (empty id). `bucket` carries a
 * scroll band, a tab label, a rank band, a bot family, or "" when the metric has no facet.
 *
 * PARTITION BY RANGE (day), monthly, so ageing out old data is a partition drop rather than a
 * mass delete. The partition key `day` is part of the primary key, as Postgres requires.
 */
export const analyticsCounters = pgTable(
  "analytics_counters",
  {
    subjectType: text("subject_type").notNull().$type<"doco" | "project" | "kind" | "site">(),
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
    subjectType: text("subject_type").notNull().$type<"doco" | "project" | "kind" | "site">(),
    subjectId: text("subject_id").notNull().default(""),
    metric: text("metric").notNull(),
    bucket: text("bucket").notNull().default(""),
    n: bigint("n", { mode: "number" }).notNull(),
  },
  (t) => [index("stats_total_subject_idx").on(t.subjectType, t.subjectId)],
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

/** Per-doco monthly unions of the daily sketches. Tiny, kept forever, not partitioned. */
export const docoUniquesMonthly = pgTable("doco_uniques_monthly", {
  docoId: text("doco_id").notNull(),
  month: date("month").notNull(),
  sketchVersion: smallint("sketch_version").notNull().default(1),
  sketch: hll("sketch").notNull(),
});

/** Site-wide unique-reader sketch per day. One row per day per sketch version; not partitioned. */
export const siteUniquesDaily = pgTable("site_uniques_daily", {
  day: date("day").notNull(),
  sketchVersion: smallint("sketch_version").notNull().default(1),
  sketch: hll("sketch").notNull(),
});

/** Site-wide monthly unions, kept forever. */
export const siteUniquesMonthly = pgTable("site_uniques_monthly", {
  month: date("month").notNull(),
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
  (t) => [index("project_uniques_daily_subject_idx").on(t.projectId, t.day)],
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
  (t) => [index("pango_history_version_idx").on(t.versionId)],
);

/** Discriminator for `analytics_counters.subject_type` / `stats_total.subject_type`. */
export type StatsSubjectType = "doco" | "project" | "kind" | "site";

/** The empty subject id used for the site-wide row (a single global subject). */
export const SITE_SUBJECT_ID = "";

// sketch_version is in every uniques key so a future hll-parameter change stores a new-version
// sketch beside the old one; cross-parameter unions error, so versions must coexist, not merge.
//
// The composite primary keys live only in the migration, so queries must not rely on a
// Drizzle-declared PK for these tables.
