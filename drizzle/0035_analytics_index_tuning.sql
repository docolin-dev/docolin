-- Analytics index tuning. Verified against pg_index on the dev branch before writing.
--
-- Three indexes are strict left-prefixes of their own table's primary key, so every lookup they
-- could serve the primary key already serves. They only cost: `stats_total_subject_idx` sits on
-- the hottest upsert target in the feature and is maintained on every rolled day.
--
--   stats_total_subject_idx           (subject_type, subject_id)
--     ⊂ stats_total_pkey              (subject_type, subject_id, metric, bucket)
--   project_uniques_daily_subject_idx (project_id, day)
--     ⊂ project_uniques_daily_pkey    (project_id, day, sketch_version)
--   pango_history_version_idx         (version_id)
--     ⊂ pango_history_pkey            (version_id, day)
--
-- doco_version_uniques_daily_subject_idx is deliberately NOT dropped: its primary key is
-- (doco_id, version_id, day, sketch_version), so (doco_id, day) is not a prefix of it.
DROP INDEX IF EXISTS "stats_total_subject_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "project_uniques_daily_subject_idx";--> statement-breakpoint
DROP INDEX IF EXISTS "pango_history_version_idx";--> statement-breakpoint

-- Both of these tables are read a whole day at a time and neither is partitioned, so a day
-- predicate had nothing to use: the rollup's existence check and same-day replace, and the CC0
-- export's daily read, all scanned the table. Every existing index on them leads with the
-- subject. Plain CREATE INDEX rather than CONCURRENTLY, because drizzle-kit runs a migration
-- inside a transaction and CONCURRENTLY cannot.
CREATE INDEX IF NOT EXISTS "project_uniques_daily_day_idx" ON "project_uniques_daily" ("day");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pango_history_day_idx" ON "pango_history" ("day");
