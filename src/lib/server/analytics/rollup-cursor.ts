// How far the rollup has actually got, shared by the three places that depend on the answer: the
// rollup, to know which days to read; the read path, so an unrolled day is not published as a day
// with no traffic; and the CC0 export, so it never publishes a day the rollup has not finished.

import { eq, inArray } from "drizzle-orm";
import { db } from "$lib/server/db";
import { meta } from "$lib/server/db/schema";

const CURSOR_KEY = "analytics_last_rolled_day";

/**
 * The newest day the rollup has completed, or null before the first run.
 *
 * The cursor only advances across an unbroken run, so every day at or before it is rolled and
 * every day after it is unknown. That is what lets the read path treat a zero as a real zero.
 */
export async function readRollupCursor(): Promise<string | null> {
  const rows = await db
    .select({ value: meta.value })
    .from(meta)
    .where(eq(meta.key, CURSOR_KEY))
    .limit(1);
  return rows.at(0)?.value ?? null;
}

const FAILURE_KEY_PREFIX = "analytics_rollup_failures:";

/**
 * How many times each of these days has failed to roll.
 *
 * A day that fails once is a transient problem and the next tick retries it. A day that fails
 * every time is different in kind: the cursor cannot pass it, so it pins the published surface at
 * the day before it and, worse, leaves the days between it and the late-arrival window in no
 * tick's list at all, where they are lost for good once Analytics Engine drops them.
 */
export async function readDayFailures(days: readonly string[]): Promise<Map<string, number>> {
  if (days.length === 0) return new Map();
  const rows = await db
    .select({ key: meta.key, value: meta.value })
    .from(meta)
    .where(
      inArray(
        meta.key,
        days.map((day) => `${FAILURE_KEY_PREFIX}${day}`),
      ),
    );
  return new Map(
    rows.map((row) => [row.key.slice(FAILURE_KEY_PREFIX.length), Number(row.value) || 0]),
  );
}

export async function recordDayFailure(day: string, previous: number): Promise<void> {
  const key = `${FAILURE_KEY_PREFIX}${day}`;
  await db
    .insert(meta)
    .values({ key, value: String(previous + 1), updatedAt: new Date() })
    .onConflictDoUpdate({
      target: meta.key,
      set: { value: String(previous + 1), updatedAt: new Date() },
    });
}

/** Cleared on success, so an hour of trouble does not count toward giving up days later. */
export async function clearDayFailure(day: string): Promise<void> {
  await db.delete(meta).where(eq(meta.key, `${FAILURE_KEY_PREFIX}${day}`));
}

const LOST_KEY_PREFIX = "analytics_lost_day:";

/**
 * Records that a day's data is gone for good, with why.
 *
 * The read path cannot work this out for itself: a day the rollup never covered has no rows, and
 * so does a day nobody read. It draws both as zero, which is fair for the second and turns the
 * first into a period-over-period comparison against traffic that was never counted. Nothing
 * consumes these rows yet, deliberately; they are written now because the moment a day is lost is
 * the only moment the fact exists, and a log line does not survive to be queried later.
 */
export async function recordLostDay(day: string, reason: string): Promise<void> {
  const key = `${LOST_KEY_PREFIX}${day}`;
  await db.insert(meta).values({ key, value: reason, updatedAt: new Date() }).onConflictDoNothing();
}

/**
 * Why a day's data is incomplete, or null when nothing was lost.
 *
 * Read by the CC0 export, which is the only consumer these rows have. Without it a day docolin
 * lost and a day nobody read are the same file: both are an object with no counter rows, and a
 * time series built on the feed averages a data-loss event into a traffic trend.
 */
export async function readLostDay(day: string): Promise<string | null> {
  const rows = await db
    .select({ value: meta.value })
    .from(meta)
    .where(eq(meta.key, `${LOST_KEY_PREFIX}${day}`))
    .limit(1);
  return rows.at(0)?.value ?? null;
}

/**
 * Withdraws that record, for the one day it can be wrong about.
 *
 * Giving up on a day advances the cursor past it, which hands it to the late-arrival pass for as
 * many more attempts as that window is wide. So a day can be written off and then roll, and the
 * only queryable account of what is missing would carry a day that is not.
 */
export async function clearLostDay(day: string): Promise<void> {
  await db.delete(meta).where(eq(meta.key, `${LOST_KEY_PREFIX}${day}`));
}

export async function writeRollupCursor(day: string): Promise<void> {
  await writeMetaDay(CURSOR_KEY, day);
}

const FIRST_DAY_KEY = "analytics_first_day";

/**
 * The first day the rollup ever completed, or null before it has completed one.
 *
 * The export needs a floor, and the rollup cursor cannot be it. On the very first run the cursor
 * jumps straight to the newest completed day, so it reports a caught-up rollup for a range it never
 * touched, and the export reads that as permission to publish a day with no rows in it at an
 * address it can never take back.
 */
export async function readFirstRolledDay(): Promise<string | null> {
  return readMetaDay(FIRST_DAY_KEY);
}

/** Written once, on the first day that ever rolls. Later runs leave it alone. */
export async function recordFirstRolledDay(day: string): Promise<void> {
  await db
    .insert(meta)
    .values({ key: FIRST_DAY_KEY, value: day, updatedAt: new Date() })
    .onConflictDoNothing();
}

const EXPORT_CURSOR_KEY = "analytics_last_exported_day";

/**
 * The newest day the CC0 export has finished with, or null before it has finished one.
 *
 * Its own cursor, because the export answers a different question from the rollup and inferring one
 * from the other loses days. The day to publish was a pure function of the clock, so it moved on
 * whether or not the day was ever written: a rollup down for a whole UTC day left that day
 * unpublished with nothing that would ever retry it, and no record of which day it was.
 */
export async function readExportCursor(): Promise<string | null> {
  return readMetaDay(EXPORT_CURSOR_KEY);
}

/** Moved only past a day that is genuinely dealt with: published, or already on file. */
export async function writeExportCursor(day: string): Promise<void> {
  await writeMetaDay(EXPORT_CURSOR_KEY, day);
}

async function readMetaDay(key: string): Promise<string | null> {
  const rows = await db.select({ value: meta.value }).from(meta).where(eq(meta.key, key)).limit(1);
  return rows.at(0)?.value ?? null;
}

async function writeMetaDay(key: string, day: string): Promise<void> {
  await db
    .insert(meta)
    .values({ key, value: day, updatedAt: new Date() })
    .onConflictDoUpdate({ target: meta.key, set: { value: day, updatedAt: new Date() } });
}
