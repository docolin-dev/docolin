-- Analytics storage. Hand-authored custom migration, because three of these tables are
-- PARTITION BY RANGE and the hll columns carry a type modifier, neither of which
-- `drizzle-kit generate` can emit. The Drizzle mirror lives in
-- src/lib/server/db/schema/analytics.ts and is deliberately kept out of the generate diff.
--
-- Every construct below was verified against the dev branch (Postgres 18, hll 2.19) on a
-- throwaway schema before being written here: the hll(12,5,0,1) column typmod persists, the
-- composite-PK partitioning works, the BRIN index propagates to child partitions, and the
-- DEFAULT partition catches a day with no explicit month partition.

-- The extension the uniques tables depend on. IF NOT EXISTS mirrors migration 0000's handling
-- of ltree/vector, and is a no-op where it is already installed (the dev branch). See the
-- handoff note: if the platform prefers extensions applied as infra, drop this line and apply
-- `CREATE EXTENSION hll` to each branch out of band before running the migration.
CREATE EXTENSION IF NOT EXISTS "hll";
--> statement-breakpoint

-- Per-day event counters. One row per (subject, day, metric, bucket); `n` is the count.
-- PARTITION BY RANGE (day) so retention is a partition drop; the partition key is part of the
-- primary key, as Postgres requires.
CREATE TABLE "analytics_counters" (
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL DEFAULT '',
	"day" date NOT NULL,
	"metric" text NOT NULL,
	"bucket" text NOT NULL DEFAULT '',
	"n" bigint NOT NULL,
	CONSTRAINT "analytics_counters_pkey" PRIMARY KEY ("subject_type", "subject_id", "day", "metric", "bucket"),
	CONSTRAINT "analytics_counters_subject_type_check" CHECK ("subject_type" IN ('doco', 'project', 'kind', 'site'))
) PARTITION BY RANGE ("day");
--> statement-breakpoint
CREATE INDEX "analytics_counters_day_brin" ON "analytics_counters" USING brin ("day");
--> statement-breakpoint
CREATE INDEX "analytics_counters_subject_idx" ON "analytics_counters" ("subject_type", "subject_id", "metric");
--> statement-breakpoint
CREATE TABLE "analytics_counters_default" PARTITION OF "analytics_counters" DEFAULT;
--> statement-breakpoint
CREATE TABLE "analytics_counters_202607" PARTITION OF "analytics_counters" FOR VALUES FROM ('2026-07-01') TO ('2026-08-01');
--> statement-breakpoint
CREATE TABLE "analytics_counters_202608" PARTITION OF "analytics_counters" FOR VALUES FROM ('2026-08-01') TO ('2026-09-01');
--> statement-breakpoint
CREATE TABLE "analytics_counters_202609" PARTITION OF "analytics_counters" FOR VALUES FROM ('2026-09-01') TO ('2026-10-01');
--> statement-breakpoint

-- All-time totals: analytics_counters collapsed over `day`. The cheap read path, so a request
-- never scans the daily history. Not partitioned (one row per subject/metric/bucket).
CREATE TABLE "stats_total" (
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL DEFAULT '',
	"metric" text NOT NULL,
	"bucket" text NOT NULL DEFAULT '',
	"n" bigint NOT NULL,
	CONSTRAINT "stats_total_pkey" PRIMARY KEY ("subject_type", "subject_id", "metric", "bucket"),
	CONSTRAINT "stats_total_subject_type_check" CHECK ("subject_type" IN ('doco', 'project', 'kind', 'site'))
);
--> statement-breakpoint
CREATE INDEX "stats_total_subject_idx" ON "stats_total" ("subject_type", "subject_id");
--> statement-breakpoint

-- One unique-reader sketch per doco per day, built by the rollup from register/rank
-- observations, never from a stored hash. Unions losslessly across days. PARTITION BY RANGE so
-- daily sketches age out while the monthly unions are kept forever. `sketch_version` is the
-- only escape from the permanent hll parameters: a future parameter change writes a new
-- version alongside rather than migrating in place (a cross-parameter union is an error).
CREATE TABLE "doco_uniques_daily" (
	"doco_id" text NOT NULL,
	"day" date NOT NULL,
	"sketch_version" smallint NOT NULL DEFAULT 1,
	"sketch" hll(12,5,0,1) NOT NULL,
	CONSTRAINT "doco_uniques_daily_pkey" PRIMARY KEY ("doco_id", "day", "sketch_version")
) PARTITION BY RANGE ("day");
--> statement-breakpoint
CREATE INDEX "doco_uniques_daily_day_brin" ON "doco_uniques_daily" USING brin ("day");
--> statement-breakpoint
CREATE TABLE "doco_uniques_daily_default" PARTITION OF "doco_uniques_daily" DEFAULT;
--> statement-breakpoint
CREATE TABLE "doco_uniques_daily_202607" PARTITION OF "doco_uniques_daily" FOR VALUES FROM ('2026-07-01') TO ('2026-08-01');
--> statement-breakpoint
CREATE TABLE "doco_uniques_daily_202608" PARTITION OF "doco_uniques_daily" FOR VALUES FROM ('2026-08-01') TO ('2026-09-01');
--> statement-breakpoint
CREATE TABLE "doco_uniques_daily_202609" PARTITION OF "doco_uniques_daily" FOR VALUES FROM ('2026-09-01') TO ('2026-10-01');
--> statement-breakpoint

-- Independent per-version daily unique-reader sketches. A reader can request more than one
-- version in a day, so these are a breakdown for comparison, never additive segments of the
-- doco-wide unique count. Daily-only because the public version chart retains daily history.
CREATE TABLE "doco_version_uniques_daily" (
	"doco_id" text NOT NULL,
	"version_id" text NOT NULL,
	"day" date NOT NULL,
	"sketch_version" smallint NOT NULL DEFAULT 1,
	"sketch" hll(12,5,0,1) NOT NULL,
	CONSTRAINT "doco_version_uniques_daily_pkey" PRIMARY KEY ("doco_id", "version_id", "day", "sketch_version")
) PARTITION BY RANGE ("day");
--> statement-breakpoint
CREATE INDEX "doco_version_uniques_daily_day_brin" ON "doco_version_uniques_daily" USING brin ("day");
--> statement-breakpoint
CREATE INDEX "doco_version_uniques_daily_subject_idx" ON "doco_version_uniques_daily" ("doco_id", "day");
--> statement-breakpoint
CREATE TABLE "doco_version_uniques_daily_default" PARTITION OF "doco_version_uniques_daily" DEFAULT;
--> statement-breakpoint
CREATE TABLE "doco_version_uniques_daily_202607" PARTITION OF "doco_version_uniques_daily" FOR VALUES FROM ('2026-07-01') TO ('2026-08-01');
--> statement-breakpoint
CREATE TABLE "doco_version_uniques_daily_202608" PARTITION OF "doco_version_uniques_daily" FOR VALUES FROM ('2026-08-01') TO ('2026-09-01');
--> statement-breakpoint
CREATE TABLE "doco_version_uniques_daily_202609" PARTITION OF "doco_version_uniques_daily" FOR VALUES FROM ('2026-09-01') TO ('2026-10-01');
--> statement-breakpoint

-- Per-doco monthly unions, kept forever. Tiny, not partitioned. `sketch_version` is in the key
-- so a future hll-parameter bump can store a new-version sketch beside the old one rather than
-- colliding (a cross-parameter union is an error, so versions never merge and must coexist).
CREATE TABLE "doco_uniques_monthly" (
	"doco_id" text NOT NULL,
	"month" date NOT NULL,
	"sketch_version" smallint NOT NULL DEFAULT 1,
	"sketch" hll(12,5,0,1) NOT NULL,
	CONSTRAINT "doco_uniques_monthly_pkey" PRIMARY KEY ("doco_id", "month", "sketch_version")
);
--> statement-breakpoint

-- Site-wide unique-reader sketch per day. One row per day per sketch version, not partitioned.
CREATE TABLE "site_uniques_daily" (
	"day" date NOT NULL,
	"sketch_version" smallint NOT NULL DEFAULT 1,
	"sketch" hll(12,5,0,1) NOT NULL,
	CONSTRAINT "site_uniques_daily_pkey" PRIMARY KEY ("day", "sketch_version")
);
--> statement-breakpoint

-- Site-wide monthly unions, kept forever.
CREATE TABLE "site_uniques_monthly" (
	"month" date NOT NULL,
	"sketch_version" smallint NOT NULL DEFAULT 1,
	"sketch" hll(12,5,0,1) NOT NULL,
	CONSTRAINT "site_uniques_monthly_pkey" PRIMARY KEY ("month", "sketch_version")
);
--> statement-breakpoint

-- Per-project unique-reader sketch per day. Its own HMAC domain, so a true per-project unique
-- count rather than a union of the project's docos' sketches (which would overcount a reader who
-- read more than one doco). One row per project per day, not partitioned.
CREATE TABLE "project_uniques_daily" (
	"project_id" text NOT NULL,
	"day" date NOT NULL,
	"sketch_version" smallint NOT NULL DEFAULT 1,
	"sketch" hll(12,5,0,1) NOT NULL,
	CONSTRAINT "project_uniques_daily_pkey" PRIMARY KEY ("project_id", "day", "sketch_version")
);
--> statement-breakpoint
CREATE INDEX "project_uniques_daily_subject_idx" ON "project_uniques_daily" ("project_id", "day");
--> statement-breakpoint

-- Sparse per-version Pango-score snapshots for a score-over-time trajectory. Written by the
-- recompute cron only when the score or stamp count changes, so most versions have no daily
-- row. `score` is null while the version is below the verification gate.
CREATE TABLE "pango_history" (
	"version_id" text NOT NULL,
	"day" date NOT NULL,
	"score" integer,
	"stamp_count" integer NOT NULL DEFAULT 0,
	CONSTRAINT "pango_history_pkey" PRIMARY KEY ("version_id", "day")
);
--> statement-breakpoint
CREATE INDEX "pango_history_version_idx" ON "pango_history" ("version_id");
