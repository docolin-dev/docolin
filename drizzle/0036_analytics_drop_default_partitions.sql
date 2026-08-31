-- Removes the DEFAULT partitions from the three partitioned analytics tables.
--
-- A DEFAULT partition reads as a safety net and is the opposite. Once a row lands in one, Postgres
-- can no longer prove that no existing row belongs to a new partition over that range, so every
-- later CREATE for that month fails permanently:
--
--   ERROR: updated partition constraint for default partition "analytics_counters_default"
--          would be violated by some row
--
-- `IF NOT EXISTS` does not cover it, and the failure is deterministic on every retry. That month
-- can then never be pruned and never aged out by dropAgedPartitions, because a DEFAULT partition
-- has no upper bound to compare against a retention cutoff.
--
-- Without a DEFAULT, the same situation raises "no partition of relation found for row" from the
-- INSERT instead. The day's DELETE and INSERT share one transaction, so it rolls back exactly as
-- it was and the next tick creates the month with nothing in the way. A transient failure costs an
-- hour rather than a month.
--
-- A PERSISTENT inability to CREATE TABLE freezes the cursor rather than losing one day at a time,
-- until the retention-window backstop records the whole stranded range at once.
--
-- Safe to run against a populated database: dropping a partition detaches and drops only the rows
-- that live in it, and the rollup only ever writes into month partitions it has just ensured. Any
-- rows found here arrived from something other than the rollup.
DROP TABLE IF EXISTS "analytics_counters_default";--> statement-breakpoint
DROP TABLE IF EXISTS "doco_uniques_daily_default";--> statement-breakpoint
DROP TABLE IF EXISTS "doco_version_uniques_daily_default";
