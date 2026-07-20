import { error, json } from "@sveltejs/kit";
import { eq } from "drizzle-orm";
import type { RequestHandler } from "./$types";
import { requireEnv } from "$lib/server/env";
import { db } from "$lib/server/db";
import { meta } from "$lib/server/db/schema";
import { addUtcDays, lagDays, rollupDays } from "$lib/analytics/rollup-days";
import {
  dueRotationNotice,
  epochSecretName,
  incomingEpoch,
  rotationNoticeKey,
} from "$lib/analytics/epoch";
import {
  ensureMonthlyPartitions,
  dropAgedPartitions,
  partitionGaps,
} from "$lib/server/analytics/partitions";
import { readCounterDay, readUniqueDay } from "$lib/server/analytics/wae";
import { replaceCounterDay, replaceUniqueDay } from "$lib/server/analytics/storage";

const CURSOR_KEY = "analytics_last_rolled_day";
const RETAIN_DAILY_MONTHS = 13;

async function readCursor(): Promise<string | null> {
  return (
    (await db.select({ value: meta.value }).from(meta).where(eq(meta.key, CURSOR_KEY)).limit(1)).at(
      0,
    )?.value ?? null
  );
}

async function writeCursor(day: string): Promise<void> {
  await db
    .insert(meta)
    .values({ key: CURSOR_KEY, value: day, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: meta.key,
      set: { value: day, updatedAt: new Date() },
    });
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

export const POST: RequestHandler = async ({ request }) => {
  if (request.headers.get("authorization") !== `Bearer ${requireEnv("CRON_SECRET")}`) {
    error(401, "unauthorized");
  }

  const now = new Date();
  await ensureMonthlyPartitions(now);
  let cursor = await readCursor();
  const initialCursor = cursor;
  const days = rollupDays(now, cursor);
  const rolled: { day: string; counters: number; sketches: number }[] = [];

  for (const day of days) {
    const counterObservations = await readCounterDay(day);
    const uniqueObservations = await readUniqueDay(day);
    const counters = await replaceCounterDay(day, counterObservations);
    const sketches = await replaceUniqueDay(day, uniqueObservations);
    rolled.push({ day, counters, sketches });

    if (cursor === null || day === addUtcDays(cursor, 1)) {
      cursor = day;
      await writeCursor(day);
    }
  }

  const dropped = await dropAgedPartitions(now, RETAIN_DAILY_MONTHS);
  const gaps = await partitionGaps();
  const lag = lagDays(now, cursor);
  if (lag > 7) {
    console.error(
      `Analytics rollup is ${String(lag)} completed days behind. WAE data is permanently lost after 92 days.`,
    );
  }
  if (Object.values(gaps).some((count) => count > 0)) {
    console.error("Analytics DEFAULT partitions contain rows", gaps);
  }
  const rotationNotice = await emitRotationNotice(now);

  return json({
    initialCursor,
    cursor,
    rolled,
    lagDays: lag,
    dropped,
    partitionGaps: gaps,
    rotationNotice,
  });
};
