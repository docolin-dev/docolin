import { env } from "$lib/server/env";
import { perturbBreakdowns, perturbCounterRows, perturbFingerprint } from "./perturb";
import type { BreakdownDistribution, PublishedBreakdowns } from "$lib/analytics/subject-stats";
import type { Cc0CounterRow } from "$lib/analytics/cc0-export";
import type { PublishedCounters } from "$lib/analytics/cc0-lines";

// The environment half of the offsets, kept apart from the mechanism in ./perturb so that one
// stays reachable by a test. Anything importing `$env/dynamic/private`, directly or through
// `$lib/server/env`, cannot be imported by `bun test` at all, which is why `public-stats.ts` has
// no tests of its own.

/**
 * The secret the offsets are drawn from, or null when it is not provisioned.
 *
 * Its own variable rather than the annual salt, and never rotated. An offset that changed would
 * change every published figure with it: a reissue would restate a day it had not corrected, and a
 * reader would watch settled numbers move on 1 January. Read at call time, because on Cloudflare
 * the platform environment is request-scoped.
 */
function perturbSecret(): string | null {
  const secret = env.ANALYTICS_PERTURB_SECRET;
  if (secret === undefined) return null;
  // Too short, or still the example value. The placeholder in `.env.example` is 39 characters, so
  // a length check alone accepts it, and an operator who copied the example would be publishing
  // offsets derived from a string committed to a public repository: invertible by anyone, for
  // every figure ever published, while looking exactly like a working deployment.
  return secret.length < 32 || secret === PLACEHOLDER_SECRET ? null : secret;
}

/** The value `.env.example` ships. Refused, so copying the example fails loudly rather than well. */
const PLACEHOLDER_SECRET = "replace-with-32-plus-char-random-string";

let warnedMissingSecret = false;

/**
 * Distributions with every bucket moved, or null when the secret is missing.
 *
 * Null means withheld, and both publishing surfaces treat it that way. Publishing the true numbers
 * instead would be the one outcome that cannot be taken back once a reader, or the open-data feed,
 * has them, and it would fail silently: the figures would look exactly as they should.
 */
export async function perturbedBreakdowns(
  subjectType: string,
  subjectId: string,
  breakdowns: Partial<Record<string, BreakdownDistribution>>,
): Promise<PublishedBreakdowns | null> {
  const secret = perturbSecret();
  if (secret === null) {
    // Once per isolate: this fires on every stats request while it is unset, and the point is that
    // somebody sees it, not that the log fills up.
    if (!warnedMissingSecret) {
      warnedMissingSecret = true;
      console.error(
        "ANALYTICS_PERTURB_SECRET is missing, shorter than 32 characters, or still the .env.example placeholder. Every breakdown is being withheld, because publishing exact counts is not something a later deploy can undo.",
      );
    }
    return null;
  }
  return (await perturbBreakdowns(
    secret,
    subjectType,
    subjectId,
    breakdowns,
  )) as PublishedBreakdowns;
}

/**
 * The fingerprint of the secret in use, or null when there is none to fingerprint.
 *
 * The caller compares it against the one on file and shouts if they differ. Exposed here rather
 * than in `perturb.ts` because only this module may see the secret itself.
 */
export async function currentPerturbFingerprint(): Promise<string | null> {
  const secret = perturbSecret();
  return secret === null ? null : perturbFingerprint(secret);
}

/**
 * A day's counter rows with every bucket moved, or with every bucket dropped when the secret is
 * missing.
 *
 * Dropped rather than refused, because the export builds one day and only the day three days back:
 * refusing would lose that day's totals permanently, and no reissue can add rows to a published
 * day. Publishing the totals without any breakdown is a state the format already has and every
 * consumer already handles, since it is what a subject under the reader floor looks like.
 */
export async function perturbedCounterRows(
  rows: readonly Cc0CounterRow[],
  soleDocoByProject: ReadonlyMap<string, string>,
): Promise<PublishedCounters> {
  const secret = perturbSecret();
  if (secret === null) {
    console.error(
      "ANALYTICS_PERTURB_SECRET is not provisioned. This day is being exported with its totals and no breakdowns at all, because a CC0 object cannot be corrected upward once published.",
    );
    return rows.filter((row) => row.bucket.length === 0) as PublishedCounters;
  }
  return (await perturbCounterRows(secret, rows, soleDocoByProject)) as PublishedCounters;
}
