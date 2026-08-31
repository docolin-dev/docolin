import { isoDay } from "./partition-util";

const DAY_MS = 86_400_000;

/**
 * How long Analytics Engine keeps a row. Past this a day is gone and no rollup can recover it.
 *
 * Cloudflare states the window as "three months", not as a day count, and the shortest three
 * calendar months are 89 days (1 February to 1 May outside a leap year). Taken at the short end
 * on purpose: reading too far back stores a truncated day as fact in tables kept forever and
 * subtracts it from the all-time totals, while stopping a day early only leaves a gap that the
 * lag alarm already reports.
 */
export const WAE_RETENTION_DAYS = 89;

export function addUtcDays(day: string, amount: number): string {
  const parsed = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(parsed)) throw new Error(`invalid UTC day: ${day}`);
  return isoDay(new Date(parsed + amount * DAY_MS));
}

/**
 * The newest day the rollup writes. Today is still accumulating, so every series and every
 * window ends here: counting a day with no rows in it shortens the current period while leaving
 * the one before it whole, and reads as a decline on a subject whose traffic never moved.
 */
export function completedUtcDay(now: Date): string {
  return isoDay(
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - DAY_MS),
  );
}

/**
 * The oldest day Analytics Engine can still answer for.
 *
 * A cursor further back than this names days whose source data no longer exists, so reading them
 * returns nothing however often it is retried. Rolling them anyway asks for data that is gone and,
 * where a day already has stored rows, trips the refusal in `replaceCounterDay` on every run.
 */
export function oldestReadableDay(now: Date): string {
  // Two days, not one: a day is readable only while its own oldest hour is, and a run can start
  // at 23:59. At the tighter bound WAE answers with the later hours only, and the day is stored
  // truncated instead of declared lost.
  return addUtcDays(completedUtcDay(now), -(WAE_RETENTION_DAYS - 2));
}

/**
 * How many of the newest completed days the rollup re-reads on every run, so Analytics Engine
 * late arrivals still land. Their stored counts can grow until they fall out of this window,
 * which is what makes them provisional to a reader; `settledThroughDay` is the same fact seen
 * from the read path.
 */
export const LATE_ARRIVAL_DAYS = 2;

/** The days the rollup re-reads for late arrivals, newest last. */
function lateArrivalDays(now: Date): string[] {
  const yesterday = completedUtcDay(now);
  return Array.from({ length: LATE_ARRIVAL_DAYS }, (_unused, index) =>
    addUtcDays(yesterday, index - (LATE_ARRIVAL_DAYS - 1)),
  );
}

/**
 * The newest day whose counts can no longer change, given how far the rollup has actually got.
 *
 * Anything after this is still inside the late-arrival window and is published as provisional.
 */
export function settledThroughDay(asOfDay: string): string {
  return addUtcDays(asOfDay, -LATE_ARRIVAL_DAYS);
}

/**
 * The day the CC0 export writes: the newest day the rollup will not touch again, so a published
 * object does not change under its consumers every hour.
 *
 * The export has no catch-up, so it must trail the late-arrival window rather than sit inside it.
 */
export function cc0ExportDay(now: Date): string {
  return settledThroughDay(completedUtcDay(now));
}

/**
 * The days the CC0 export still owes, oldest first.
 *
 * The export walks a cursor of its own because it answers a different question from the rollup, and
 * inferring one from the other lost days in both directions. The day to publish used to be a pure
 * function of the clock: it moved on whether or not that day was ever written, so a rollup down for
 * one UTC day left a permanent hole nothing retried, and on the first run the clock named a day
 * three back that the rollup had never touched, which published as a day with no traffic at an
 * address that cannot be withdrawn.
 *
 * `firstRolledDay` is the floor, so nothing before the rollup's own first day is ever published.
 * A day past the rollup cursor stops the walk rather than being skipped, because skipping is what
 * made the holes.
 */
export function exportDaysDue(
  lastExported: string | null,
  firstRolledDay: string | null,
  target: string,
  rollupCursor: string | null,
  max: number,
): { days: string[]; waitingForRollup: boolean } {
  if (firstRolledDay === null || rollupCursor === null) {
    return { days: [], waitingForRollup: true };
  }
  const days: string[] = [];
  let day = lastExported === null ? firstRolledDay : addUtcDays(lastExported, 1);
  while (day <= target) {
    if (rollupCursor < day) return { days, waitingForRollup: true };
    if (days.length >= max) return { days, waitingForRollup: false };
    days.push(day);
    day = addUtcDays(day, 1);
  }
  return { days, waitingForRollup: false };
}

/**
 * The two jobs one run has, kept apart because they answer failure differently.
 *
 * A pending day has never been rolled: the cursor may only move across a run of them, a day that
 * keeps failing has to be given up on eventually, and giving up loses that day for good. A late
 * arrival is a day already rolled and stored, re-read so counts that reached Analytics Engine
 * afterwards still land. Failing to re-read one costs a top-up, not a day, so it must not spend a
 * retry budget, must not be reported as missing, and must not hold the cursor.
 *
 * Told apart here rather than guessed at by the caller, which also keeps each list chronological.
 * One combined list would order the older late day after the newer pending one whenever the cursor
 * sits a single day behind, which is the state after every UTC midnight.
 */
export interface RollupDays {
  /** Never rolled, oldest first. Capped at `maxGapDays`. */
  pending: string[];
  /** Already rolled, re-read for late arrivals. */
  lateArrivals: string[];
}

export function rollupDays(now: Date, lastRolledDay: string | null, maxGapDays = 5): RollupDays {
  if (!Number.isInteger(maxGapDays) || maxGapDays < 1) {
    throw new Error(`maxGapDays must be a positive integer, got ${String(maxGapDays)}`);
  }
  const yesterday = completedUtcDay(now);
  const lateDays = lateArrivalDays(now);
  // Before the first successful run nothing is stored, so the late window has never been rolled
  // either and every day in it is pending.
  if (lastRolledDay === null) return { pending: lateDays, lateArrivals: [] };

  const pending: string[] = [];
  let candidate = addUtcDays(lastRolledDay, 1);
  while (candidate <= yesterday && pending.length < maxGapDays) {
    pending.push(candidate);
    candidate = addUtcDays(candidate, 1);
  }
  return { pending, lateArrivals: lateDays.filter((day) => !pending.includes(day)) };
}

/**
 * How many completed days the rollup is behind.
 *
 * A null cursor is not zero lag. Before the first successful run every completed day is
 * outstanding, and reporting zero there hides the one shape that matters most: a rollup that has
 * never worked at all, because its token or its extension was never provisioned.
 */
export function lagDays(now: Date, lastRolledDay: string | null): number {
  if (lastRolledDay === null) return WAE_RETENTION_DAYS;
  const yesterday = completedUtcDay(now);
  return Math.max(0, Math.round((Date.parse(yesterday) - Date.parse(lastRolledDay)) / DAY_MS));
}
