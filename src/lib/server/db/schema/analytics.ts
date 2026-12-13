import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { docos, versions } from "./docos";
import { projects } from "./projects";

const hll = customType<{ data: string }>({ dataType: () => "hll(11,5,0,1)" });
const empty = sql`hll_empty(11,5,0,1)`;
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- preserve Drizzle column builder inference
const count = (name: string) =>
  bigint(name, { mode: "bigint" })
    .notNull()
    .default(sql`0`);
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- preserve Drizzle column builder inference
const labels = (name: string) =>
  text(name)
    .array()
    .notNull()
    .default(sql`'{}'::text[]`);
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- preserve Drizzle column builder inference
const time = (name: string) => timestamp(name, { withTimezone: true }).notNull().defaultNow();
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- preserve Drizzle column builder inference
const identity = () => ({
  subjectType: text("subject_type").notNull(),
  subjectId: text("subject_id").notNull().default(""),
  metric: text("metric").notNull(),
});
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- preserve Drizzle column builder inference
const counter = () => ({
  ...identity(),
  bucket: text("bucket").notNull().default(""),
  n: bigint("n", { mode: "bigint" }).notNull(),
});
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- preserve Drizzle column builder inference
const unique = () => ({
  scope: text("scope").notNull(),
  subjectId: text("subject_id").notNull().default(""),
  sketchVersion: smallint("sketch_version").notNull().default(1),
});

export const analyticsDays = pgTable(
  "analytics_days",
  {
    day: date("day").primaryKey(),
    status: text("status").notNull(),
    appliedToTotals: boolean("applied_to_totals").notNull().default(false),
    doAcked: boolean("do_acked").notNull().default(false),
    ackAttempts: smallint("ack_attempts").notNull().default(0),
    doGenerationId: text("do_generation_id"),
    doSealId: text("do_seal_id"),
    sketchKeyId: text("sketch_key_id"),
    degradedClasses: labels("degraded_classes"),
    unverifiedSlots: smallint("unverified_slots").notNull().default(0),
    failedSlots: smallint("failed_slots").notNull().default(0),
    attempts: smallint("attempts").notNull().default(0),
    lastErrorCode: text("last_error_code"),
    updatedAt: time("updated_at"),
  },
  (t) => [check("analytics_days_status", sql`${t.status} in ('pending','settled','lost')`)],
);
export const analyticsYears = pgTable("analytics_years", {
  year: smallint("year").primaryKey(),
  keyId: text("key_id").notNull(),
  continuityBroken: boolean("continuity_broken").notNull().default(false),
  updatedAt: time("updated_at"),
});
export const analyticsCountersDaily = pgTable(
  "analytics_counters_daily",
  { ...counter(), day: date("day").notNull() },
  (t) => [
    primaryKey({ columns: [t.subjectType, t.subjectId, t.day, t.metric, t.bucket] }),
    index("analytics_daily_day").on(t.day),
    check(
      "analytics_daily_subject_v2",
      sql`${t.subjectType} in ('site','project','doco') or (${t.subjectType}='doco_version' and ${t.metric} in ('page_views','reads','actions','ai_fetches') and ${t.bucket}='' and ${t.n}>=25)`,
    ),
  ],
);
export const analyticsTotals = pgTable("analytics_totals", counter(), (t) => [
  primaryKey({ columns: [t.subjectType, t.subjectId, t.metric, t.bucket] }),
  check(
    "analytics_totals_subject",
    sql`${t.subjectType} in ('site','project','doco','doco_version')`,
  ),
]);
export const analyticsBreakdownSnapshots = pgTable(
  "analytics_breakdown_snapshots",
  {
    ...identity(),
    publishedAsOfDay: date("published_as_of_day"),
    rawTotalAtPublish: count("raw_total_at_publish"),
    publishedJson: jsonb("published_json"),
    cohortKeyId: text("cohort_key_id"),
    cohortSketch: hll("cohort_sketch").notNull().default(empty),
    cohortEvents: count("cohort_events"),
  },
  (t) => [
    primaryKey({ columns: [t.subjectType, t.subjectId, t.metric] }),
    check("analytics_snapshot_subject", sql`${t.subjectType} in ('site','project','doco')`),
  ],
);
export const analyticsDominanceBounds = pgTable(
  "analytics_dominance_bounds",
  {
    subjectType: text("subject_type").notNull(),
    subjectId: uuid("subject_id").notNull(),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    docoId: uuid("doco_id").references(() => docos.id, { onDelete: "cascade" }),
    metric: text("metric").notNull(),
    n: count("n"),
  },
  (t) => [
    primaryKey({ columns: [t.subjectType, t.subjectId, t.metric] }),
    check(
      "analytics_bounds_identity",
      sql`(${t.subjectType}='project' AND ${t.projectId} IS NOT NULL AND ${t.projectId}=${t.subjectId} AND ${t.docoId} IS NULL)
 OR (${t.subjectType}='doco' AND ${t.docoId} IS NOT NULL AND ${t.docoId}=${t.subjectId} AND ${t.projectId} IS NULL)`,
    ),
    index("analytics_bounds_doco")
      .on(t.docoId)
      .where(sql`${t.docoId} IS NOT NULL`),
    index("analytics_bounds_project")
      .on(t.projectId)
      .where(sql`${t.projectId} IS NOT NULL`),
  ],
);
export const analyticsUniquesDaily = pgTable(
  "analytics_uniques_daily",
  {
    ...unique(),
    day: date("day").notNull(),
    keyId: text("key_id").notNull(),
    sketch: hll("sketch").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.subjectId, t.day, t.sketchVersion] }),
    index("analytics_uniques_day").on(t.day),
    check("analytics_daily_scope", sql`${t.scope} in ('site','project','doco')`),
  ],
);
export const analyticsUniquesYearly = pgTable(
  "analytics_uniques_yearly",
  {
    ...unique(),
    year: smallint("year").notNull(),
    sketch: hll("sketch").notNull().default(empty),
    reads: count("reads"),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.subjectId, t.year, t.sketchVersion] }),
    check("analytics_yearly_scope", sql`${t.scope} in ('site','project','doco')`),
  ],
);
export const analyticsCanaryFailures = pgTable(
  "analytics_canary_failures",
  {
    day: date("day").notNull(),
    slotIndex: smallint("slot_index").notNull(),
    doGenerationId: text("do_generation_id").notNull(),
    outcome: text("outcome").notNull(),
    recordedAt: time("recorded_at"),
  },
  (t) => [
    primaryKey({ columns: [t.day, t.slotIndex, t.doGenerationId] }),
    check("analytics_slot_range", sql`${t.slotIndex} BETWEEN 0 AND 95`),
  ],
);
export const analyticsRecoveryOps = pgTable(
  "analytics_recovery_ops",
  {
    opId: text("op_id").primaryKey(),
    status: text("status").notNull(),
    startDay: date("start_day").notNull(),
    capturedEpoch: integer("captured_epoch").notNull(),
    doObjectIdHex: text("do_object_id_hex").notNull(),
    generationId: text("generation_id"),
    appliedEpoch: integer("applied_epoch"),
    createdAt: time("created_at"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [check("analytics_op_status", sql`${t.status} in ('held','completed','superseded')`)],
);
export const analyticsFlushProgress = pgTable("analytics_flush_progress", {
  day: date("day").primaryKey(),
  generationId: text("generation_id").notNull(),
  sealId: text("seal_id").notNull(),
  expectedCounterRows: integer("expected_counter_rows").notNull(),
  expectedBreakdownRows: integer("expected_breakdown_rows").notNull().default(0),
  expectedHllRows: integer("expected_hll_rows").notNull(),
  cappedClasses: labels("capped_classes"),
  canarySlotsLo: count("canary_slots_lo"),
  canarySlotsHi: count("canary_slots_hi"),
  ingestSlotsLo: count("ingest_slots_lo"),
  ingestSlotsHi: count("ingest_slots_hi"),
  browserIngestSlotsLo: count("browser_ingest_slots_lo"),
  browserIngestSlotsHi: count("browser_ingest_slots_hi"),
  wipeConfirmed: boolean("wipe_confirmed").notNull().default(false),
  // Frozen before the matching generation's raw canary samples expire.
  retainedCoverage: jsonb("retained_coverage").$type<{
    lost: boolean;
    degraded: string[];
    failed: number;
    unverified: number;
  }>(),
  countersCursor: text("counters_cursor"),
  countersDone: boolean("counters_done").notNull().default(false),
  hllCursor: text("hll_cursor"),
  hllDone: boolean("hll_done").notNull().default(false),
  updatedAt: time("updated_at"),
});
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- preserve Drizzle column builder inference
const stage = () => ({ day: date("day").notNull(), sealId: text("seal_id").notNull() });
export const analyticsFlushCountersStage = pgTable(
  "analytics_flush_counters_stage",
  { ...stage(), class: text("class").notNull(), ...counter() },
  (t) => [
    primaryKey({
      columns: [t.day, t.sealId, t.class, t.subjectType, t.subjectId, t.metric, t.bucket],
    }),
    check(
      "analytics_stage_class",
      sql`${t.class} in ('doco_headlines','doco_versions','search','mcp')`,
    ),
  ],
);
export const analyticsFlushHllStage = pgTable(
  "analytics_flush_hll_stage",
  {
    ...stage(),
    scope: text("scope").notNull(),
    subjectId: text("subject_id").notNull(),
    keyId: text("key_id").notNull(),
    sketch: hll("sketch").notNull(),
  },
  (t) => [primaryKey({ columns: [t.day, t.sealId, t.scope, t.subjectId] })],
);
export const pangoHistory = pgTable(
  "pango_history",
  {
    versionId: uuid("version_id")
      .notNull()
      .references(() => versions.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    score: integer("score"),
    stampCount: integer("stamp_count").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.versionId, t.day] })],
);
export const pangoObservationDays = pgTable("pango_observation_days", {
  day: date("day").primaryKey(),
});
