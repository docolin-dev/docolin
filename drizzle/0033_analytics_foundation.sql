CREATE TABLE "analytics_breakdown_snapshots" (
	"subject_type" text NOT NULL,
	"subject_id" text DEFAULT '' NOT NULL,
	"metric" text NOT NULL,
	"published_as_of_day" date,
	"raw_total_at_publish" bigint DEFAULT 0 NOT NULL,
	"published_json" jsonb,
	"cohort_key_id" text,
	"cohort_sketch" hll(11,5,0,1) DEFAULT hll_empty(11,5,0,1) NOT NULL,
	"cohort_events" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "analytics_breakdown_snapshots_subject_type_subject_id_metric_pk" PRIMARY KEY("subject_type","subject_id","metric"),
	CONSTRAINT "analytics_snapshot_subject" CHECK ("analytics_breakdown_snapshots"."subject_type" in ('site','project','doco'))
);
--> statement-breakpoint
CREATE TABLE "analytics_canary_failures" (
	"day" date NOT NULL,
	"slot_index" smallint NOT NULL,
	"do_generation_id" text NOT NULL,
	"outcome" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_canary_failures_day_slot_index_do_generation_id_pk" PRIMARY KEY("day","slot_index","do_generation_id"),
	CONSTRAINT "analytics_slot_range" CHECK ("analytics_canary_failures"."slot_index" BETWEEN 0 AND 95)
);
--> statement-breakpoint
CREATE TABLE "analytics_counters_daily" (
	"subject_type" text NOT NULL,
	"subject_id" text DEFAULT '' NOT NULL,
	"metric" text NOT NULL,
	"bucket" text DEFAULT '' NOT NULL,
	"n" bigint NOT NULL,
	"day" date NOT NULL,
	CONSTRAINT "analytics_counters_daily_subject_type_subject_id_day_metric_bucket_pk" PRIMARY KEY("subject_type","subject_id","day","metric","bucket"),
	CONSTRAINT "analytics_daily_subject" CHECK ("analytics_counters_daily"."subject_type" in ('site','project','doco'))
);
--> statement-breakpoint
CREATE TABLE "analytics_days" (
	"day" date PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"applied_to_totals" boolean DEFAULT false NOT NULL,
	"do_acked" boolean DEFAULT false NOT NULL,
	"ack_attempts" smallint DEFAULT 0 NOT NULL,
	"do_generation_id" text,
	"do_seal_id" text,
	"sketch_key_id" text,
	"degraded_classes" text[] DEFAULT '{}'::text[] NOT NULL,
	"unverified_slots" smallint DEFAULT 0 NOT NULL,
	"failed_slots" smallint DEFAULT 0 NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_days_status" CHECK ("analytics_days"."status" in ('pending','settled','lost'))
);
--> statement-breakpoint
CREATE TABLE "analytics_dominance_bounds" (
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"project_id" uuid,
	"doco_id" uuid,
	"metric" text NOT NULL,
	"n" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "analytics_dominance_bounds_subject_type_subject_id_metric_pk" PRIMARY KEY("subject_type","subject_id","metric"),
	CONSTRAINT "analytics_bounds_identity" CHECK (("analytics_dominance_bounds"."subject_type"='project' AND "analytics_dominance_bounds"."project_id" IS NOT NULL AND "analytics_dominance_bounds"."project_id"="analytics_dominance_bounds"."subject_id" AND "analytics_dominance_bounds"."doco_id" IS NULL)
 OR ("analytics_dominance_bounds"."subject_type"='doco' AND "analytics_dominance_bounds"."doco_id" IS NOT NULL AND "analytics_dominance_bounds"."doco_id"="analytics_dominance_bounds"."subject_id" AND "analytics_dominance_bounds"."project_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "analytics_flush_counters_stage" (
	"day" date NOT NULL,
	"seal_id" text NOT NULL,
	"class" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text DEFAULT '' NOT NULL,
	"metric" text NOT NULL,
	"bucket" text DEFAULT '' NOT NULL,
	"n" bigint NOT NULL,
	CONSTRAINT "analytics_flush_counters_stage_day_seal_id_class_subject_type_subject_id_metric_bucket_pk" PRIMARY KEY("day","seal_id","class","subject_type","subject_id","metric","bucket"),
	CONSTRAINT "analytics_stage_class" CHECK ("analytics_flush_counters_stage"."class" in ('doco_headlines','doco_versions','search','mcp'))
);
--> statement-breakpoint
CREATE TABLE "analytics_flush_hll_stage" (
	"day" date NOT NULL,
	"seal_id" text NOT NULL,
	"scope" text NOT NULL,
	"subject_id" text NOT NULL,
	"key_id" text NOT NULL,
	"sketch" hll(11,5,0,1) NOT NULL,
	CONSTRAINT "analytics_flush_hll_stage_day_seal_id_scope_subject_id_pk" PRIMARY KEY("day","seal_id","scope","subject_id")
);
--> statement-breakpoint
CREATE TABLE "analytics_flush_progress" (
	"day" date PRIMARY KEY NOT NULL,
	"generation_id" text NOT NULL,
	"seal_id" text NOT NULL,
	"expected_counter_rows" integer NOT NULL,
	"expected_breakdown_rows" integer DEFAULT 0 NOT NULL,
	"expected_hll_rows" integer NOT NULL,
	"capped_classes" text[] DEFAULT '{}'::text[] NOT NULL,
	"canary_slots_lo" bigint DEFAULT 0 NOT NULL,
	"canary_slots_hi" bigint DEFAULT 0 NOT NULL,
	"ingest_slots_lo" bigint DEFAULT 0 NOT NULL,
	"ingest_slots_hi" bigint DEFAULT 0 NOT NULL,
	"browser_ingest_slots_lo" bigint DEFAULT 0 NOT NULL,
	"browser_ingest_slots_hi" bigint DEFAULT 0 NOT NULL,
	"counters_cursor" text,
	"counters_done" boolean DEFAULT false NOT NULL,
	"hll_cursor" text,
	"hll_done" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_recovery_ops" (
	"op_id" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"start_day" date NOT NULL,
	"captured_epoch" integer NOT NULL,
	"do_object_id_hex" text NOT NULL,
	"generation_id" text,
	"applied_epoch" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "analytics_op_status" CHECK ("analytics_recovery_ops"."status" in ('held','completed','superseded'))
);
--> statement-breakpoint
CREATE TABLE "analytics_totals" (
	"subject_type" text NOT NULL,
	"subject_id" text DEFAULT '' NOT NULL,
	"metric" text NOT NULL,
	"bucket" text DEFAULT '' NOT NULL,
	"n" bigint NOT NULL,
	CONSTRAINT "analytics_totals_subject_type_subject_id_metric_bucket_pk" PRIMARY KEY("subject_type","subject_id","metric","bucket"),
	CONSTRAINT "analytics_totals_subject" CHECK ("analytics_totals"."subject_type" in ('site','project','doco','doco_version'))
);
--> statement-breakpoint
CREATE TABLE "analytics_uniques_daily" (
	"scope" text NOT NULL,
	"subject_id" text DEFAULT '' NOT NULL,
	"sketch_version" smallint DEFAULT 1 NOT NULL,
	"day" date NOT NULL,
	"key_id" text NOT NULL,
	"sketch" hll(11,5,0,1) NOT NULL,
	CONSTRAINT "analytics_uniques_daily_scope_subject_id_day_sketch_version_pk" PRIMARY KEY("scope","subject_id","day","sketch_version"),
	CONSTRAINT "analytics_daily_scope" CHECK ("analytics_uniques_daily"."scope" in ('site','project','doco'))
);
--> statement-breakpoint
CREATE TABLE "analytics_uniques_yearly" (
	"scope" text NOT NULL,
	"subject_id" text DEFAULT '' NOT NULL,
	"sketch_version" smallint DEFAULT 1 NOT NULL,
	"year" smallint NOT NULL,
	"sketch" hll(11,5,0,1) DEFAULT hll_empty(11,5,0,1) NOT NULL,
	"reads" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "analytics_uniques_yearly_scope_subject_id_year_sketch_version_pk" PRIMARY KEY("scope","subject_id","year","sketch_version"),
	CONSTRAINT "analytics_yearly_scope" CHECK ("analytics_uniques_yearly"."scope" in ('site','project','doco'))
);
--> statement-breakpoint
CREATE TABLE "analytics_years" (
	"year" smallint PRIMARY KEY NOT NULL,
	"key_id" text NOT NULL,
	"continuity_broken" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pango_history" (
	"version_id" uuid NOT NULL,
	"day" date NOT NULL,
	"score" integer,
	"stamp_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "pango_history_version_id_day_pk" PRIMARY KEY("version_id","day")
);
--> statement-breakpoint
CREATE TABLE "pango_observation_days" (
	"day" date PRIMARY KEY NOT NULL
);
--> statement-breakpoint
ALTER TABLE "analytics_dominance_bounds" ADD CONSTRAINT "analytics_dominance_bounds_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_dominance_bounds" ADD CONSTRAINT "analytics_dominance_bounds_doco_id_docos_id_fk" FOREIGN KEY ("doco_id") REFERENCES "public"."docos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pango_history" ADD CONSTRAINT "pango_history_version_id_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "analytics_daily_day" ON "analytics_counters_daily" USING btree ("day");--> statement-breakpoint
CREATE INDEX "analytics_bounds_doco" ON "analytics_dominance_bounds" USING btree ("doco_id") WHERE "analytics_dominance_bounds"."doco_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "analytics_bounds_project" ON "analytics_dominance_bounds" USING btree ("project_id") WHERE "analytics_dominance_bounds"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "analytics_uniques_day" ON "analytics_uniques_daily" USING btree ("day");