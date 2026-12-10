import { and, count, eq, inArray } from "drizzle-orm";
import type { PageServerLoad } from "./$types";
import { requirePlatformAdmin } from "$lib/server/admin-guard";
import { db } from "$lib/server/db";
import { deletionRequests, reports } from "$lib/server/db/schema";
import { URGENT_REASONS } from "$lib/moderation-reasons";

// Counts for the hub's Moderation card, so urgent work is visible without
// opening the queue. Independently enforces admin auth before touching the DB.
export const load: PageServerLoad = async ({ locals }) => {
  requirePlatformAdmin(locals);
  const [urgent, pending] = await Promise.all([
    db
      .select({ c: count() })
      .from(reports)
      .where(and(eq(reports.status, "open"), inArray(reports.reason, URGENT_REASONS))),
    db.select({ c: count() }).from(deletionRequests).where(eq(deletionRequests.status, "pending")),
  ]);
  return {
    urgentReports: urgent[0]?.c ?? 0,
    pendingDeletions: pending[0]?.c ?? 0,
  };
};
