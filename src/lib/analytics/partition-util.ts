// Pure helpers for monthly-partition maintenance, kept apart from the DB-touching sibling in
// server/ (which imports $lib/server/db) so they are unit-testable without a database.
// No env, no imports; all date reasoning is UTC.

/** First day of the month `offset` months from the month containing `day`, in UTC. */
export function monthStart(day: Date, offset: number): Date {
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + offset, 1));
}

/**
 * The month starts that must have a partition before `days` are written, plus `monthsAhead`
 * months of headroom. Deduplicated and ordered oldest first.
 *
 * The days decide this, not the clock. A rollup rewrites the last two completed days and reaches
 * further back to close a gap, so it writes into the previous month at the start of every month.
 * A month derived only from `now` would leave those rows with nowhere to go, and their day fails
 * on insert rather than being written.
 */
export function partitionMonths(now: Date, days: readonly string[], monthsAhead: number): Date[] {
  const starts = new Map<string, Date>();
  for (let offset = 0; offset <= monthsAhead; offset += 1) {
    const start = monthStart(now, offset);
    starts.set(isoDay(start), start);
  }
  for (const day of days) {
    const start = monthStart(new Date(`${day}T00:00:00Z`), 0);
    starts.set(isoDay(start), start);
  }
  return [...starts.values()].sort((left, right) => left.getTime() - right.getTime());
}

/** `YYYY-MM-DD` for a date, in UTC, without pulling in a date library. */
export function isoDay(day: Date): string {
  return day.toISOString().slice(0, 10);
}

/**
 * Whether a string is exactly the `YYYY-MM-DD` `isoDay` produces.
 *
 * By round trip rather than by pattern, so it agrees with the producer by construction and cannot
 * accept a date that does not exist. Anything a caller puts in an object key or a `::date` cast
 * should come through here first: Postgres accepts `2026-7-3` and a trailing space, and a key
 * built from either is a key no reader ever fetches.
 */
export function isIsoDay(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  // The round trip alone is not enough: an expanded year is also ten characters and also survives
  // `toISOString().slice(0, 10)` unchanged, so `+020264-07` and `-000001-01` are both fixpoints of
  // `isoDay`. Neither is a day, and the only caller puts the value straight into an object key.
  const year = parsed.getUTCFullYear();
  return year >= 0 && year <= 9999 && isoDay(parsed) === value;
}

/** `YYYYmm` suffix used to name a month's partition, e.g. `analytics_counters_202607`. */
export function monthSuffix(day: Date): string {
  const year = String(day.getUTCFullYear());
  const month = String(day.getUTCMonth() + 1).padStart(2, "0");
  return `${year}${month}`;
}

/**
 * How many months of daily partitions are kept. Here rather than beside the cron that consumes it,
 * so a test can hold it: it is the multiplicand in a DROP TABLE.
 */
export const RETAIN_DAILY_MONTHS = 13;

/**
 * The exclusive-upper-bound cutoff `YYYY-MM-DD` for a retention window: partitions whose whole
 * range ends at or before this may be dropped. Throws on a negative or fractional
 * `retainMonths`, because that would move the cutoff into the present or future and select live
 * partitions for deletion, and this feeds DROP TABLE.
 */
export function retentionCutoff(now: Date, retainMonths: number): string {
  if (!Number.isInteger(retainMonths) || retainMonths < 0) {
    throw new Error(`retainMonths must be a non-negative integer, got ${String(retainMonths)}`);
  }
  return isoDay(monthStart(now, -retainMonths));
}

/**
 * Whether a child partition with this bound is safe to drop at this cutoff.
 *
 * The only caller feeds DROP TABLE, so both halves are load-bearing. A bound with no upper day
 * names no range to compare against a cutoff and is never dropped. A month partition goes only
 * once its whole range is behind the cutoff: its upper bound is exclusive, so a bound equal to the
 * cutoff has no in-range day left, and one after it still has live days.
 */
export function isDroppablePartition(bound: string | null, cutoffIso: string): boolean {
  const upper = upperBoundOf(bound);
  return upper !== null && upper <= cutoffIso;
}

/** Extracts the exclusive upper day from a `FOR VALUES FROM ('a') TO ('b')` bound clause. */
export function upperBoundOf(bound: string | null): string | null {
  if (bound === null) return null;
  const marker = "TO ('";
  const start = bound.indexOf(marker);
  if (start === -1) return null;
  const from = start + marker.length;
  const end = bound.indexOf("'", from);
  if (end === -1) return null;
  return bound.slice(from, end);
}
