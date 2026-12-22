// When a git source syncs next. A healthy source is polled once a day. A failing one
// waits longer after every failure and is paused after a month, whatever the cause: a
// forge answers the same 404 for a private, deleted, or renamed repo, so there is
// nothing reliable to tell causes apart by.

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const POLL_INTERVAL_MS = DAY_MS;
const FIRST_RETRY_MS = 15 * MINUTE_MS;
const NOTIFY_AFTER_MS = DAY_MS;
// The cron runs every 15 minutes, and a sync ends a little after the tick that started
// it. Our own delays are cut short by this much, so the next sync doesn't just miss the
// tick it is meant for and wait for another one.
const TICK_SLACK_MS = 5 * MINUTE_MS;
export const PAUSE_AFTER_DAYS = 30;

export interface FailureState {
  /** When the current run of failures started, or null if the last sync worked. */
  failingSince: Date | null;
  /** When the owner was told about the current run of failures. */
  failureNotifiedAt: Date | null;
  /** When scheduled syncs stopped. A push or a manual sync still runs. */
  pausedAt: Date | null;
}

export interface SyncSchedule extends FailureState {
  /** When the cron picks the source up again. Null is due now, unless paused. */
  nextSyncAt: Date | null;
}

export type FailureNotice = "failing" | "paused";

/** Due now, with no failures on record. */
export const NEW_SCHEDULE: SyncSchedule = {
  nextSyncAt: null,
  failingSince: null,
  failureNotifiedAt: null,
  pausedAt: null,
};

export function scheduleAfterSuccess(now: Date): SyncSchedule {
  return {
    ...NEW_SCHEDULE,
    nextSyncAt: new Date(now.getTime() + POLL_INTERVAL_MS - TICK_SLACK_MS),
  };
}

export function scheduleAfterFailure(
  state: FailureState,
  now: Date,
  retryAfterSeconds?: number,
): { schedule: SyncSchedule; notice: FailureNotice | null } {
  const failingSince = state.failingSince ?? now;
  const failingForMs = now.getTime() - failingSince.getTime();

  // A push or a manual sync on a paused source failed. It stays paused, and the owner
  // already knows.
  if (state.pausedAt !== null) {
    return { schedule: { ...state, failingSince, nextSyncAt: null }, notice: null };
  }

  if (failingForMs >= PAUSE_AFTER_DAYS * DAY_MS) {
    return {
      schedule: { failingSince, failureNotifiedAt: now, pausedAt: now, nextSyncAt: null },
      notice: "paused",
    };
  }

  const shouldNotify = failingForMs >= NOTIFY_AFTER_MS && state.failureNotifiedAt === null;
  return {
    schedule: {
      failingSince,
      failureNotifiedAt: shouldNotify ? now : state.failureNotifiedAt,
      pausedAt: null,
      nextSyncAt: new Date(now.getTime() + retryDelayMs(failingForMs, retryAfterSeconds)),
    },
    notice: shouldNotify ? "failing" : null,
  };
}

// Waiting as long as it has already been failing doubles the delay each time:
// 15 minutes, 30, 1 hour, and so on up to a day.
function retryDelayMs(failingForMs: number, retryAfterSeconds: number | undefined): number {
  const backoffMs = Math.min(failingForMs + FIRST_RETRY_MS, DAY_MS) - TICK_SLACK_MS;
  // Retry-After can also be a date, which the forge clients parse to NaN.
  const requestedMs = Number.isFinite(retryAfterSeconds) ? (retryAfterSeconds ?? 0) * 1000 : 0;
  return Math.max(backoffMs, Math.min(requestedMs, DAY_MS));
}
