import { describe, expect, it } from "bun:test";
import {
  scheduleAfterFailure,
  scheduleAfterSuccess,
  type FailureNotice,
  type SyncSchedule,
} from "./schedule";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const START = new Date("2026-01-01T00:00:00Z");

const healthy = { failingSince: null, failureNotifiedAt: null, pausedAt: null };

function after(ms: number): Date {
  return new Date(START.getTime() + ms);
}

/** Runs the cron every 15 minutes, with every sync failing 20 seconds after its tick,
 *  until the source is paused. Delays are the minutes between tries. */
function failUntilPaused(): { delays: number[]; notices: [FailureNotice, number][] } {
  const delays: number[] = [];
  const notices: [FailureNotice, number][] = [];
  let state: SyncSchedule = { ...healthy, nextSyncAt: START };
  let lastTry = 0;
  for (let tick = 0; state.nextSyncAt !== null; tick += 15 * MINUTE) {
    if (state.nextSyncAt > after(tick)) continue;
    if (tick > 0) delays.push((tick - lastTry) / MINUTE);
    lastTry = tick;
    const { schedule, notice } = scheduleAfterFailure(state, after(tick + 20_000));
    if (notice !== null) notices.push([notice, tick / DAY]);
    state = schedule;
  }
  return { delays, notices };
}

describe("scheduleAfterFailure", () => {
  it("doubles the delay up to a day, then pauses", () => {
    const { delays } = failUntilPaused();
    expect(delays.slice(0, 9)).toEqual([15, 30, 60, 120, 240, 480, 960, 1440, 1440]);
    expect(delays.length).toBeLessThan(40);
  });

  it("tells the owner once after a day and once when it pauses", () => {
    const { notices } = failUntilPaused();
    expect(notices.map(([notice]) => notice)).toEqual(["failing", "paused"]);
    expect(notices[0][1]).toBeGreaterThanOrEqual(1);
    expect(notices[0][1]).toBeLessThan(2);
    expect(notices[1][1]).toBeGreaterThanOrEqual(30);
    expect(notices[1][1]).toBeLessThan(31);
  });

  it("only reports the pause when it has been failing for months", () => {
    const { schedule, notice } = scheduleAfterFailure(
      { ...healthy, failingSince: START },
      after(150 * DAY),
    );
    expect(notice).toBe("paused");
    expect(schedule.nextSyncAt).toBeNull();
  });

  it("stays paused and quiet when a push fails while paused", () => {
    const paused = { failingSince: START, failureNotifiedAt: START, pausedAt: after(30 * DAY) };
    const { schedule, notice } = scheduleAfterFailure(paused, after(40 * DAY));
    expect(notice).toBeNull();
    expect(schedule).toEqual({ ...paused, nextSyncAt: null });
  });

  it("waits as long as a rate limit asks for, at most a day", () => {
    const next = (seconds: number): Date | null =>
      scheduleAfterFailure(healthy, START, seconds).schedule.nextSyncAt;
    const usual = scheduleAfterFailure(healthy, START).schedule.nextSyncAt;
    expect(next(3600)).toEqual(after(60 * MINUTE));
    expect(next(19 * 60)).toEqual(after(19 * MINUTE));
    expect(next(10)).toEqual(usual);
    expect(next(1_000_000)).toEqual(after(DAY));
    expect(next(Number.NaN)).toEqual(usual);
  });
});

describe("scheduleAfterSuccess", () => {
  it("syncs again on the same tick a day later", () => {
    const next = scheduleAfterSuccess(after(20_000)).nextSyncAt?.getTime() ?? 0;
    expect(next).toBeLessThanOrEqual(after(DAY).getTime());
    expect(next).toBeGreaterThan(after(DAY - 15 * MINUTE).getTime());
  });
});
