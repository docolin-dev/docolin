-- Repeated rollups update non-indexed counters and sketches. Reserve room on
-- each heap page for a second tuple so PostgreSQL can avoid index rewrites.
-- This only changes future page placement. No table rewrite is required.
ALTER TABLE "analytics_totals" SET (fillfactor = 50);--> statement-breakpoint
ALTER TABLE "analytics_uniques_yearly" SET (fillfactor = 50);--> statement-breakpoint
ALTER TABLE "analytics_dominance_bounds" SET (fillfactor = 50);--> statement-breakpoint
ALTER TABLE "analytics_breakdown_snapshots" SET (fillfactor = 50);
