// Pure helpers for monthly-partition maintenance, split out from the DB-touching module so
// they can be unit-tested without a database (the sibling in server/ imports $lib/server/db).
// No env, no imports; all date reasoning is UTC.

/** First day of the month `offset` months from the month containing `day`, in UTC. */
export function monthStart(day: Date, offset: number): Date {
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + offset, 1));
}

/** `YYYY-MM-DD` for a date, in UTC, without pulling in a date library. */
export function isoDay(day: Date): string {
  return day.toISOString().slice(0, 10);
}

/** `YYYYmm` suffix used to name a month's partition, e.g. `analytics_counters_202607`. */
export function monthSuffix(day: Date): string {
  const year = String(day.getUTCFullYear());
  const month = String(day.getUTCMonth() + 1).padStart(2, "0");
  return `${year}${month}`;
}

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
