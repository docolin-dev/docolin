// The salt epoch.
//
// A HyperLogLog union deduplicates a reader only if that reader hashes to the same register
// in both sketches. So the salt epoch defines the largest window over which a unique count
// is TRUE. Rotate the salt daily, as the usual cookieless-analytics writeup suggests, and
// `hll_union_agg` across a month silently returns the sum of daily uniques: every returning
// reader counted again, no error, no warning, no symptom.
//
// docolin uses a CALENDAR YEAR epoch. Every window inside a year (day, week, month, quarter,
// year) is an exact lossless union. Cross-year windows are not, so we publish per-year
// figures and never a fabricated all-time unique count.
//
// The privacy argument runs the opposite way to intuition, and only because docolin never
// stores a hash (see ./hll.ts). The residual attack is that somebody holding both the epoch's
// secret (ANALYTICS_SECRET_<year>) and the database could test "did this address read this doco
// during the epoch". A SHORTER epoch gives that attacker FINER temporal resolution on the answer. A
// year gives the coarsest useful answer, and the previous year's secret is removed at rotation
// (the cron warns; the removal itself is manual), after which its sketches are untestable
// forever. That is the salt-destruction idea applied at the granularity where it buys something.
//
// Pure: no env, no crypto. All reasoning is in UTC; a local-time epoch would shift the
// rotation for readers in other zones and split a day across two salts.

/** How many days before rotation the platform admins are warned. The day itself always warns. */
export const ROTATION_NOTICE_DAYS = [7, 2] as const;

const MS_PER_DAY = 86_400_000;

/** The epoch a moment belongs to: its UTC calendar year, as a string. */
export function analyticsEpoch(now: Date): string {
  return String(now.getUTCFullYear());
}

/** The environment variable holding the secret for an epoch, e.g. `ANALYTICS_SECRET_2026`. */
export function epochSecretName(epoch: string): string {
  return `ANALYTICS_SECRET_${epoch}`;
}

/** UTC midnight on the day `now` falls in. */
function utcMidnight(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

/**
 * Whole days from `now`'s UTC day to the next epoch boundary (1 January, 00:00 UTC).
 * On 31 December this is 1; on 1 January it is a full year, because the boundary just passed.
 */
export function daysUntilNextEpoch(now: Date): number {
  const nextBoundary = Date.UTC(now.getUTCFullYear() + 1, 0, 1);
  return Math.round((nextBoundary - utcMidnight(now)) / MS_PER_DAY);
}

/** Whether `now` falls on an epoch boundary, i.e. rotation is due today. */
export function isRotationDay(now: Date): boolean {
  return now.getUTCMonth() === 0 && now.getUTCDate() === 1;
}

/**
 * The rotation notice due today, or null. Zero on the rotation day itself, and otherwise the days
 * remaining, on the days ROTATION_NOTICE_DAYS lists.
 *
 * The rotation day is answered before the list is consulted, because `daysUntilNextEpoch` measures
 * to the NEXT boundary: on 1 January the boundary has just passed, so it reports a full year.
 *
 * The rollup runs repeatedly within a day, so the caller must deduplicate on `rotationNoticeKey`
 * before sending anything.
 */
export function dueRotationNotice(now: Date): number | null {
  if (isRotationDay(now)) return 0;
  const remaining = daysUntilNextEpoch(now);
  for (const day of ROTATION_NOTICE_DAYS) {
    if (day === remaining) return remaining;
  }
  return null;
}

/**
 * Idempotency key for a notice, stored in the `meta` table so repeated ticks send it
 * once. Keyed on the epoch being rotated INTO, so the day-of notice and the warnings that
 * preceded it in the prior December all point at the same rotation.
 */
export function rotationNoticeKey(now: Date, daysRemaining: number): string {
  const incoming = daysRemaining === 0 ? now.getUTCFullYear() : now.getUTCFullYear() + 1;
  return `analytics_salt_notice:${String(incoming)}:${String(daysRemaining)}`;
}

/** The epoch a rotation notice is warning about, i.e. the one whose secret must exist next. */
export function incomingEpoch(now: Date, daysRemaining: number): string {
  return String(daysRemaining === 0 ? now.getUTCFullYear() : now.getUTCFullYear() + 1);
}
