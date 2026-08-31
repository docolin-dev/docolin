import { joinKeyParts } from "$lib/analytics/key-separator";
import { offsetSubjectOf } from "$lib/analytics/subject-alias";
import {
  coversWholeMetric,
  PERTURB_BOUND,
  publishesRemainder,
  type BreakdownDistribution,
} from "$lib/analytics/subject-stats";

/**
 * Offsets applied to published breakdown counts, so that subtracting a known contribution does not
 * yield an unknown one.
 *
 * The reader floor decides WHETHER a distribution is published. It cannot decide whether the
 * readers behind it are real: a register is one address prefix for one day, IPv6 is cut to a /64,
 * and a single ISP delegation hands one subscriber 256 of them. So anyone can be 25 readers of a
 * doco nobody reads, open its breakdowns, and then subtract the padding they themselves sent to
 * read the handful of real readers underneath. Raising the floor does not help, because the floor
 * is the thing being manufactured.
 *
 * An offset removes the payoff instead of raising the price. It is drawn per subject, metric and
 * bucket, so an attacker who learns one bucket's offset by owning all the traffic behind it learns
 * nothing about any other bucket or any other subject. It is drawn from a secret, so it cannot be
 * recomputed from the published figures. And it is fixed for a given key, so watching a count grow
 * one padded event at a time never steps across a boundary that reveals it.
 *
 * WHAT THIS DOES NOT DO. It is not differential privacy and carries no budget. One observation of
 * one bucket is protected. Many correlated observations are not: the export publishes a row per
 * day, each with its own offset, so a consumer summing a year of days averages the offsets down
 * relative to the sum. It removes the cheap attack; it is not a guarantee.
 */

const OFFSET_SPAN = PERTURB_BOUND + 1;

/**
 * The key an offset is drawn for: subject, metric, bucket, and the day for a per-day figure or the
 * empty string for an all-time one, so the page and the export never hand one offset to two
 * different numbers. Uses the feature's own key separator, so a bucket carrying a separator cannot
 * be made to collide with another subject's.
 */
export function perturbKey(
  subjectType: string,
  subjectId: string,
  metric: string,
  bucket: string,
  day: string,
): string {
  return joinKeyParts(subjectType, subjectId, metric, bucket, day);
}

/**
 * Draws each key's offset.
 *
 * Async because it is a real HMAC rather than a hand-rolled mix: the secret is the only thing
 * between a published count and its true value, so the mapping from key to offset must be one
 * nobody can invert from a handful of known pairs.
 */
export async function perturbOffsets(
  secret: string,
  keys: readonly string[],
): Promise<Map<string, number>> {
  const encoder = new TextEncoder();
  const signingKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const offsets = new Map<string, number>();
  for (const name of keys) {
    if (offsets.has(name)) continue;
    const digest = await crypto.subtle.sign("HMAC", signingKey, encoder.encode(name));
    const bytes = new Uint8Array(digest);
    // Four bytes over a span of 25 leaves a modulo bias under one part in 10^8, far below the
    // point where it would say anything the offset's own bounds do not already say.
    const draw = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
    offsets.set(name, draw % OFFSET_SPAN);
  }
  return offsets;
}

/**
 * A short, stable fingerprint of the secret, for noticing that it changed.
 *
 * The secret is never rotated, and it cannot be read back out of Cloudflare, so nothing else can
 * tell a redeploy that set it correctly from one that set it to something else. A different secret
 * silently restates every all-time figure on every page at once, and each restatement hands an
 * observer another independent sample of the same true count, which is the one thing the offsets
 * are supposed to prevent.
 *
 * Stored in the database and NEVER published. It is 64 raw bits over a known label, where an offset
 * is four bytes reduced to one of twenty-five, so publishing it would let anyone confirm a guessed
 * secret outright.
 */
export async function perturbFingerprint(secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode("docolin-perturb-secret"));
  return [...new Uint8Array(digest).slice(0, 8)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** A published count with its offset applied. Offsets are upward, so this only ever grows. */
export function perturbed(n: number, offset: number | undefined): number {
  return n + (offset ?? 0);
}

/**
 * A day's published counter rows, with every bucket moved by its own offset.
 *
 * Applied at FIRST PUBLICATION ONLY, because a reissue re-filters the object that was published
 * and would move it a second time. That is why this sits beside the export route rather than
 * inside `applyCc0Rules`, which both paths run.
 *
 * Bucketless rows are each metric's own total and stay EXACT, including where that metric's buckets
 * were moved. Rebuilding them from the moved buckets was tried and removed: five events carry two
 * moved dimensions, and summing both into one parent doubled it, which then failed the exact-sum
 * check a reissue applies and withdrew the version split entirely. It also bought nothing, since
 * the per-day parent totals are published exactly elsewhere.
 *
 * So `sum(buckets) - total` gives a ladder's total offset. The offsets protect one bucket within a
 * ladder, not the ladder's sum, and the published doco says so.
 */
export async function perturbCounterRows<
  T extends {
    subject_type: string;
    subject_id: string;
    day: string;
    metric: string;
    bucket: string;
    n: string;
  },
>(
  secret: string,
  rows: readonly T[],
  soleDocoByProject: ReadonlyMap<string, string>,
): Promise<T[]> {
  const movable = (row: T): boolean => row.bucket.length > 0 && !coversWholeMetric(row.metric);
  const keyOf = (row: T): string => {
    const subject = offsetSubjectOf(
      { subjectType: row.subject_type, subjectId: row.subject_id },
      soleDocoByProject,
    );
    return perturbKey(subject.subjectType, subject.subjectId, row.metric, row.bucket, row.day);
  };
  const offsets = await perturbOffsets(secret, rows.filter(movable).map(keyOf));
  // Through BigInt, because `n` is a bigint column carried as text precisely so a count past 2^53
  // survives the round trip, and Number would undo that on the way past.
  return rows.map((row) => {
    if (!movable(row)) return row;
    const moved = BigInt(row.n) + BigInt(offsets.get(keyOf(row)) ?? 0);
    return { ...row, n: moved.toString() };
  });
}

/**
 * The all-time distributions a page publishes, with every bucket moved by its own offset.
 *
 * `total` is rebuilt from the moved rows rather than carried over, because the renderer derives
 * the unnamed gap as `total - sum(rows)`: leaving the true total beside moved rows would show a
 * gap that is really the offsets, and moving rows upward past the total would show a negative one.
 * The gap is a published figure in its own right, so it gets an offset too, drawn under the empty
 * bucket name that no real bucket can take.
 */
export async function perturbBreakdowns(
  secret: string,
  subjectType: string,
  subjectId: string,
  breakdowns: Partial<Record<string, BreakdownDistribution>>,
): Promise<Partial<Record<string, BreakdownDistribution>>> {
  const all = Object.entries(breakdowns).filter(
    (entry): entry is [string, BreakdownDistribution] => entry[1] !== undefined,
  );
  // A version split is left alone, and it is the only breakdown that is. It is the one asked to
  // add up to its parent total exactly, and the export drops a split that does not: moving its
  // buckets would publish them once and then withdraw the whole split on the first reissue, which
  // re-filters what was published. It is also the breakdown least worth moving, since it says
  // which version of the content was read rather than anything about who read it.
  const [moved, kept] = [
    all.filter(([metric]) => !coversWholeMetric(metric)),
    all.filter(([metric]) => coversWholeMetric(metric)),
  ];
  const keys: string[] = [];
  for (const [metric, distribution] of moved) {
    for (const row of distribution.rows) {
      keys.push(perturbKey(subjectType, subjectId, metric, row.bucket, ""));
    }
    keys.push(perturbKey(subjectType, subjectId, metric, "", ""));
  }
  const offsets = await perturbOffsets(secret, keys);

  return Object.fromEntries([
    ...kept,
    ...moved.map(([metric, distribution]) => {
      const rows = distribution.rows.map((row) => ({
        bucket: row.bucket,
        n: perturbed(
          row.n,
          offsets.get(perturbKey(subjectType, subjectId, metric, row.bucket, "")),
        ),
      }));
      const published = rows.reduce((sum, row) => sum + row.n, 0);
      const gap = distribution.total - distribution.rows.reduce((sum, row) => sum + row.n, 0);
      const shownGap = publishesRemainder(gap)
        ? perturbed(gap, offsets.get(perturbKey(subjectType, subjectId, metric, "", "")))
        : 0;
      return [metric, { total: published + shownGap, rows }] as const;
    }),
  ]);
}
