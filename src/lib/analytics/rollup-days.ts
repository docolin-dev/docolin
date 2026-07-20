import { isoDay } from "./partition-util";

const DAY_MS = 86_400_000;

export function addUtcDays(day: string, amount: number): string {
  const parsed = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(parsed)) throw new Error(`invalid UTC day: ${day}`);
  return isoDay(new Date(parsed + amount * DAY_MS));
}

export function completedUtcDay(now: Date): string {
  return isoDay(
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - DAY_MS),
  );
}

/** Missing days first, then the two completed days re-read for late arrivals. */
export function rollupDays(now: Date, lastRolledDay: string | null, maxGapDays = 5): string[] {
  if (!Number.isInteger(maxGapDays) || maxGapDays < 1) {
    throw new Error(`maxGapDays must be a positive integer, got ${String(maxGapDays)}`);
  }
  const yesterday = completedUtcDay(now);
  const lateDays = [addUtcDays(yesterday, -1), yesterday];
  if (lastRolledDay === null) return lateDays;

  const days: string[] = [];
  let candidate = addUtcDays(lastRolledDay, 1);
  while (candidate <= yesterday && days.length < maxGapDays) {
    days.push(candidate);
    candidate = addUtcDays(candidate, 1);
  }
  for (const day of lateDays) {
    if (!days.includes(day)) days.push(day);
  }
  return days;
}

export function lagDays(now: Date, lastRolledDay: string | null): number {
  if (lastRolledDay === null) return 0;
  const yesterday = completedUtcDay(now);
  return Math.max(0, Math.round((Date.parse(yesterday) - Date.parse(lastRolledDay)) / DAY_MS));
}
