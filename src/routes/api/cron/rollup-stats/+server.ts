import { error, json } from "@sveltejs/kit";
import { eq } from "drizzle-orm";
import type { RequestHandler } from "./$types";
import { currentPerturbFingerprint } from "$lib/server/analytics/perturb-env";
import type { PerturbSecretState } from "$lib/analytics/cron-health";
import { isCronRequest } from "$lib/server/cron-auth";
import { requireEnv } from "$lib/server/env";
import { db } from "$lib/server/db";
import { meta } from "$lib/server/db/schema";
import {
  addUtcDays,
  lagDays,
  oldestReadableDay,
  rollupDays,
  WAE_RETENTION_DAYS,
} from "$lib/analytics/rollup-days";
import {
  clearDayFailure,
  clearLostDay,
  readDayFailures,
  readFirstRolledDay,
  readRollupCursor,
  recordDayFailure,
  recordFirstRolledDay,
  recordLostDay,
  writeRollupCursor,
} from "$lib/server/analytics/rollup-cursor";
import {
  analyticsEpoch,
  dueRotationNotice,
  epochSecretName,
  incomingEpoch,
  rotationNoticeKey,
} from "$lib/analytics/epoch";
import type { WaeCounterRow } from "$lib/analytics/counter-rollup";
import { isHumanClass } from "$lib/analytics/ua";
import { ensureMonthlyPartitions, dropAgedPartitions } from "$lib/server/analytics/partitions";
import { RETAIN_DAILY_MONTHS } from "$lib/analytics/partition-util";
import { readCounterDay, readUniqueDay } from "$lib/server/analytics/wae";
import { replaceCounterDay, replaceUniqueDay } from "$lib/server/analytics/storage";

/**
 * How many times one day may fail before the rollup passes it and moves on.
 *
 * The tick is hourly, so this is a few hours of retrying. Holding the cursor indefinitely is the
 * worse failure: it freezes every published page at the day before the bad one and strands the
 * days between it and the late-arrival window, which no tick then visits at all. Passing a day
 * loses it, loudly and on purpose.
 */
const MAX_DAY_ATTEMPTS = 5;

/** Page reads by clients the edge would have written a unique register for. */
function humanPageRequests(observations: readonly WaeCounterRow[]): number {
  return observations
    .filter((row) => row.event === "page_request" && isHumanClass(row.uaClass))
    .reduce((sum, row) => sum + row.n, 0);
}

async function emitRotationNotice(now: Date): Promise<string | null> {
  const remaining = dueRotationNotice(now);
  if (remaining === null) return null;
  const epoch = incomingEpoch(now, remaining);
  const key = rotationNoticeKey(now, remaining);
  const inserted = await db
    .insert(meta)
    .values({ key, value: epochSecretName(epoch) })
    .onConflictDoNothing()
    .returning({ key: meta.key });
  if (inserted.length === 0) return null;
  console.warn(
    remaining === 0
      ? `Analytics secret rotation is due now. Remove the prior secret after confirming ${epochSecretName(epoch)} is active.`
      : `Analytics secret rotation is due in ${String(remaining)} days. Provision ${epochSecretName(epoch)}.`,
  );
  return key;
}

const PERTURB_FINGERPRINT_KEY = "analytics_perturb_fingerprint";

/**
 * Whether the perturbation secret is the one this deployment has always used.
 *
 * Recorded on the first tick that sees a secret, and compared on every tick after. Nothing else can
 * notice: the secret is write-only in Cloudflare and deliberately never rotated, so a redeploy that
 * set it to a different value looks exactly like one that set it correctly, while every all-time
 * figure on every page silently restates. Each restatement is another independent sample of the
 * same true count, which is what the offsets exist to deny.
 */
async function checkPerturbFingerprint(): Promise<PerturbSecretState> {
  const fingerprint = await currentPerturbFingerprint();
  if (fingerprint === null) return "missing";
  const inserted = await db
    .insert(meta)
    .values({ key: PERTURB_FINGERPRINT_KEY, value: fingerprint })
    .onConflictDoNothing()
    .returning({ key: meta.key });
  if (inserted.length > 0) return "ok";
  const stored = await db
    .select({ value: meta.value })
    .from(meta)
    .where(eq(meta.key, PERTURB_FINGERPRINT_KEY));
  // No row means somebody removed it between the insert and here, which is the operator silencing
  // this check rather than the secret being wrong. Nothing to compare against, so nothing to say.
  if (stored.length === 0 || stored[0].value === fingerprint) return "ok";
  // Both branches, because this cannot tell them apart and only one of them is a problem. Naming
  // just the restore was worse than saying nothing in the case an operator is most likely to hit:
  // a first deploy that recorded a throwaway value, where the secret in hand is the RIGHT one and
  // the recorded baseline is the mistake. It told them to go back to the wrong secret, and forbade
  // the one action that fixes it.
  console.error(
    `ANALYTICS_PERTURB_SECRET is not the one recorded under ${PERTURB_FINGERPRINT_KEY}. If the secret in place is the intended one and the recorded value was a mistake, delete that meta row and the next tick records this secret instead. If the secret in place is wrong, restore the intended one: every published breakdown figure has changed, and each such change gives an observer another sample of the same underlying count.`,
  );
  return "changed";
}

export const POST: RequestHandler = async ({ request }) => {
  if (!isCronRequest(request, requireEnv("CRON_SECRET"))) error(401, "unauthorized");

  const now = new Date();
  // The monthly unions are normally rebuilt only for the docos a replaced day touched, so a wrong
  // month row never heals: once the month ends, nothing re-reads its days. The first tick after
  // midnight rebuilds them whole. The first day that rolls claims it, and `replaceUniqueDay`
  // repairs that day's month and the one before it, so the repair reaches both of a run's days.
  let wholeMonthRepairOwed = now.getUTCHours() === 0;
  let cursor = await readRollupCursor();
  const initialCursor = cursor;

  // A cursor older than WAE's window names days whose source data is gone. Retrying them cannot
  // recover anything, and because the gap days are rolled first, one of them failing would hold
  // up every day that is still readable. The cursor moves to the edge of the window instead, and
  // says how much went unrecorded.
  const readableFrom = oldestReadableDay(now);
  const strandedAfter = cursor !== null && addUtcDays(cursor, 1) < readableFrom ? cursor : null;
  const abandoned = strandedAfter !== null;
  if (strandedAfter !== null) {
    console.error(
      `Analytics rollup was ${String(lagDays(now, strandedAfter))} days behind, past WAE's ${String(WAE_RETENTION_DAYS)} day window. Days after ${strandedAfter} and before ${readableFrom} are permanently unrecorded.`,
    );
    // Every day the jump skips, recorded one by one. The cursor about to move is the only thing
    // that still knows which days those were, and the alternative is a log line nobody can query.
    for (let day = addUtcDays(strandedAfter, 1); day < readableFrom; day = addUtcDays(day, 1)) {
      await recordLostDay(day, "fell past the Analytics Engine retention window");
    }
    cursor = addUtcDays(readableFrom, -1);
    // Written now, and after the rows above rather than before, because giving up on those days is
    // a decision this run has already made durable. Leaving it to `advanceCursorPast` would tie it
    // to a day rolling, and a run whose first readable day fails would arrive at the same stranded
    // cursor next hour and walk the whole range again, once an hour, for as long as it kept
    // failing. Writing the cursor first would risk the opposite: a jump nothing recorded.
    await writeRollupCursor(cursor);
  }

  const { pending, lateArrivals } = rollupDays(now, cursor);
  // Reported, never thrown. There is no DEFAULT partition to catch a day whose month is missing, so
  // its INSERT raises inside the day's transaction and that day rolls back untouched and is retried
  // next tick; the other days in the run are unaffected and still worth rolling.
  const partitionError = await ensureMonthlyPartitions(now, [...pending, ...lateArrivals]);
  const rolled: { day: string; counters: number; sketches: number }[] = [];
  // Trouble that does not fail the run and has no field of its own. `ctx.waitUntil` settles every
  // job and never rethrows, so a line logged here and nowhere else reaches no channel: the cron
  // Worker reads this body and has no other way to know. Logging and reporting are one call, so a
  // later site cannot do the first without the second.
  const warnings: string[] = [];
  const warn = (message: string): void => {
    console.error(message);
    warnings.push(message);
  };
  // With no cursor the run adopts the late-arrival window and nothing before it, writing no lost-day
  // row for the days it steps over. `lagDays` is then measured from the cursor this run leaves, so
  // the body reports a caught-up rollup on the one run that skipped the most.
  if (initialCursor === null && pending.length > 0) {
    warn(
      `Analytics rollup had no cursor and is adopting ${pending[0]} onward. Any earlier day is not rolled and is not recorded as lost.`,
    );
  }
  const failed: { day: string; error: string }[] = [];
  const abandonedDays: string[] = [];
  /** Pending days that failed, which are the only ones a retry budget applies to. */
  const chargeable: string[] = [];
  let cursorMayAdvance = true;

  // The cursor may only move across an unbroken run of pending days, which is what
  // `cursorMayAdvance` tracks. Without it a run whose earliest day failed would set the cursor to
  // a later one, leaving the failed day behind the cursor and out of the late-day window, so
  // nothing would ever roll it again.
  const advanceCursorPast = async (day: string): Promise<void> => {
    if (!cursorMayAdvance) return;
    if (cursor !== null && day !== addUtcDays(cursor, 1)) return;
    cursor = day;
    await writeRollupCursor(day);
  };

  // Per day, so one that cannot be rolled does not take the rest of the run with it, including the
  // retention drop and the alarms below that exist to report exactly this.
  const rollDay = async (day: string): Promise<boolean> => {
    try {
      const counterObservations = await readCounterDay(day);
      const uniqueObservations = await readUniqueDay(day);
      // A sampled rank is an undercount that nothing downstream can correct or even detect, so the
      // one chance to notice it is here, while the interval WAE reported is still in hand.
      const sampled = uniqueObservations.reduce(
        (most, row) => Math.max(most, row.sampleInterval),
        1,
      );
      if (sampled > 1) {
        warn(
          `Analytics uniques for ${day} were sampled at 1 in ${String(sampled)}. That day's unique counts are an undercount.`,
        );
      }
      const counters = await replaceCounterDay(day, counterObservations);
      const sketches = await replaceUniqueDay(day, uniqueObservations, wholeMonthRepairOwed);
      // Cleared after the call, not before: a throw would otherwise spend the repair with nothing
      // re-owing it until the next midnight.
      wholeMonthRepairOwed = false;
      rolled.push({ day, counters, sketches });
      // A day people read and nobody was counted on cannot happen while the pipeline works: the
      // edge writes a register for every human page request. It is what an unprovisioned epoch
      // secret looks like, and that failure is otherwise completely silent. Nothing downstream
      // can detect it either, because an empty year makes every breakdown on every subject
      // disappear, which reads exactly like a quiet commons.
      //
      // Measured against human reads, not against counters: a day of nothing but crawlers has
      // counters and no registers, and is healthy.
      if (humanPageRequests(counterObservations) > 0 && sketches === 0) {
        warn(
          `Analytics recorded page reads for ${day} and not one unique reader. Check that ${epochSecretName(analyticsEpoch(new Date(`${day}T00:00:00Z`)))} is provisioned on the edge Worker. That day's readers are unrecoverable.`,
        );
      }
      return true;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      failed.push({ day, error: message });
      console.error(`Analytics rollup failed for ${day}: ${message}`);
      return false;
    }
  };

  // Pending days carry the whole state machine: the cursor moves across them, a day that keeps
  // failing is eventually given up on, and giving up loses it for good.
  // Late arrivals are read too, because a day given up on is still inside that window: its rows
  // are the evidence the day was written off, and the loop below withdraws that if the day rolls.
  const failures = await readDayFailures([...pending, ...lateArrivals]);
  for (const day of pending) {
    const failedBefore = failures.get(day) ?? 0;
    if (failedBefore >= MAX_DAY_ATTEMPTS) {
      abandonedDays.push(day);
      console.error(
        `Analytics rollup gave up on ${day} after ${String(failedBefore)} attempts. That day is permanently missing.`,
      );
      await recordLostDay(day, `abandoned after ${String(failedBefore)} attempts`);
      await advanceCursorPast(day);
      continue;
    }
    if (await rollDay(day)) {
      if (failedBefore > 0) await clearDayFailure(day);
      await advanceCursorPast(day);
    } else {
      cursorMayAdvance = false;
      chargeable.push(day);
    }
  }

  // A late arrival is a day already stored, re-read so counts that reached Analytics Engine after
  // it rolled still land. Failing to re-read one costs a top-up, not a day, so it never touches
  // the cursor and is never reported as missing. It is still reported as a failure, so a run where
  // nothing at all worked still answers non-2xx.
  for (const day of lateArrivals) {
    if (!(await rollDay(day))) continue;
    // A day with attempts against it reaches here only after being given up on, since the pending
    // path clears them the moment it rolls one. Rolling it now proves both records wrong, and
    // leaving them would strand a failure count nothing clears and an entry in the missing-days
    // account for a day that is present.
    if ((failures.get(day) ?? 0) > 0) {
      await clearDayFailure(day);
      await clearLostDay(day);
    }
  }

  // Only a run that rolled something may charge a day for failing. An expired token or a WAE
  // outage fails every day of every tick, so counting those would spend the whole budget on every
  // day within a few hours and abandon days the source still holds. A day is poison only when the
  // same run proved the pipeline works on another day.
  //
  // Pending days only, which is why `chargeable` exists rather than reusing `failed`: charging a
  // late arrival would rob the real attempt it gets once the cursor reaches it, and the row would
  // never be cleared either, since only the pending path clears one. At steady state both late
  // days sit behind the cursor forever, so every such charge is a permanent row nothing reads.
  if (rolled.length > 0) {
    for (const day of chargeable) {
      await recordDayFailure(day, failures.get(day) ?? 0);
    }
  }

  // The floor the export publishes from, written once and never moved. The rollup cursor cannot
  // serve: on the first run it jumps straight to the newest completed day, so it claims to be
  // caught up over a range it never read, and the export took that as permission to publish a day
  // with no rows in it at an address that cannot be withdrawn.
  if ((await readFirstRolledDay()) === null && rolled.length > 0) {
    await recordFirstRolledDay(rolled.map((entry) => entry.day).reduce((a, b) => (a < b ? a : b)));
  }

  const dropped = await dropAgedPartitions(now, RETAIN_DAILY_MONTHS);
  const lag = lagDays(now, cursor);
  if (lag > 7) {
    console.error(
      `Analytics rollup is ${String(lag)} completed days behind. WAE data is permanently lost after ${String(WAE_RETENTION_DAYS)} days.`,
    );
  }
  if (partitionError !== null) {
    console.error(`Analytics partition maintenance failed: ${partitionError}`);
  }
  const rotationNotice = await emitRotationNotice(now);
  const perturbSecretState = await checkPerturbFingerprint();

  // Reported after the maintenance above, so a bad day never costs the retention drop or the
  // alarms. One bad day among several is not a failed run: it stays uncounted in the cursor and
  // the next tick retries it. A run where every day FAILED is, and it is the shape a missing
  // token or a missing extension takes, so it answers non-2xx, which the cron Worker logs at
  // error level where a 200 with a sad body is logged as OK. That log line is the whole signal:
  // the Worker settles every job and never rethrows, so Cloudflare records the trigger itself as
  // successful either way. A run that only abandoned days answers 2xx, because giving up is a
  // decision this code made deliberately and already reported, not a pipeline that is down.
  const isTotalFailure = failed.length > 0 && rolled.length === 0;
  return json(
    {
      initialCursor,
      cursor,
      rolled,
      failed,
      abandonedDays,
      abandonedBefore: abandoned ? readableFrom : null,
      lagDays: lag,
      dropped,
      partitionError,
      rotationNotice,
      perturbSecretState,
      warnings,
    },
    { status: isTotalFailure ? 500 : 200 },
  );
};
