// Cron worker. CF fires `scheduled()` on the schedule declared in wrangler.toml;
// that handler calls the docolin app's /api/cron/* endpoints with the shared
// secret. It also consumes the sync queue: `queue()` turns each { gitSourceId }
// message into one drain chunk on the app (/api/sync/drain), which re-enqueues
// itself while work remains. All real logic lives in the main app.

import type { ScheduledEvent, ExecutionContext, MessageBatch } from "@cloudflare/workers-types";
import { UNHEALTHY_PERTURB_STATES } from "../../src/lib/analytics/cron-health";

interface Env {
  DOCOLIN_BASE_URL: string;
  CRON_SECRET: string;
}

// Body of a sync-queue message (mirrors src/lib/sync/queue.ts in the main app):
// which git source to drain. The job state itself lives in the sync_jobs row.
interface SyncQueueMessage {
  gitSourceId: string;
}

// The content jobs fired each tick, in parallel. sync pulls fresh content; recompute-scores
// refreshes Pango scores from the stamps ledger; embed-versions fills in the dense search
// vectors for newly latest versions.
const CRON_PATHS = ["/api/cron/sync", "/api/cron/recompute-scores", "/api/cron/embed-versions"];

async function runAnalyticsJobs(env: Env): Promise<void> {
  // Rollup first, so the export sees this tick's cursor, but ALWAYS run the export: it processes
  // withdrawal triggers before it looks at the cursor, and gating it on the rollup would let a
  // failing rollup hold a withdrawal open indefinitely. It refuses an incomplete day by itself.
  await triggerCron(env, "/api/cron/rollup-stats");
  await triggerCron(env, "/api/cron/export-analytics");
}

/**
 * Once an hour: the rollup rewrites the same two completed days the export deliberately trails,
 * so a tick never changes a day already published. A range, so a denser schedule costs a repeated
 * (idempotent) rollup rather than no rollup at all.
 */
function isAnalyticsTick(minuteOfHour: number): boolean {
  return minuteOfHour < 15;
}

export default {
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const minuteOfHour = new Date(event.scheduledTime).getUTCMinutes();
    ctx.waitUntil(
      Promise.allSettled([
        ...CRON_PATHS.map((path) => triggerCron(env, path)),
        ...(isAnalyticsTick(minuteOfHour) ? [runAnalyticsJobs(env)] : []),
      ]),
    );
  },

  // One message = one git source to drain. Fire a single chunk via /api/sync/drain;
  // the app re-enqueues a follow-up message itself while work remains, so we just
  // trigger and ack. A failed delivery is retried (backoff, then dead-letter queue).
  async queue(batch: MessageBatch<SyncQueueMessage>, env: Env): Promise<void> {
    // Dedupe within the batch: the lease serializes duplicates anyway, but there
    // is no point hitting /drain twice for the same source in one batch.
    const seen = new Set<string>();
    for (const message of batch.messages) {
      const { gitSourceId } = message.body;
      if (seen.has(gitSourceId)) {
        message.ack();
        continue;
      }
      seen.add(gitSourceId);
      if (await drainOne(env, gitSourceId)) message.ack();
      else message.retry();
    }
  },
};

async function triggerCron(env: Env, path: string): Promise<boolean> {
  const url = `${env.DOCOLIN_BASE_URL}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CRON_SECRET}`,
      },
    });
  } catch (err) {
    console.error(
      `cron: fetch ${url} threw: ${err instanceof Error ? err.message : "unknown error"}`,
    );
    return false;
  }

  if (!res.ok) {
    const body = await safeText(res);
    console.error(`cron: ${url} returned ${String(res.status)} ${res.statusText}: ${body}`);
    return false;
  }

  const body = await safeText(res);
  if (isUnhealthy(body)) console.error(`cron: ${url} reported a problem: ${body}`);
  else console.log(`cron: ${url} OK: ${body}`);
  return true;
}

/** What the analytics jobs report about themselves. Every field is optional: two endpoints answer
 *  different shapes, and neither promises a field the other has. */
interface CronOutcome {
  failed?: unknown;
  abandonedDays?: unknown;
  abandonedBefore?: unknown;
  partitionError?: unknown;
  rotationNotice?: unknown;
  perturbSecretState?: unknown;
  waitingForRollup?: unknown;
  lagDays?: unknown;
  warnings?: unknown;
}

/**
 * Whether a 2xx body is actually reporting trouble.
 *
 * Most of what goes wrong in the analytics jobs answers 200 with a sad body, deliberately: one bad
 * day among several is not a failed run, and abandoning a day is a decision the rollup made and
 * already recorded. But `ctx.waitUntil` settles every job and never rethrows, so Cloudflare's cron
 * dashboard reports success no matter what, and a `console.log` is not something anyone finds.
 * This is the one place every job's outcome passes through, so it is the one place worth reading
 * the body: an operator can then filter this Worker to level=error and see only real trouble.
 *
 * `lagDays` of 1 only means the UTC day turned before this hour's tick reached it; a healthy rollup
 * reports 0. Beyond that it is not catching up, which no other field says.
 *
 * `warnings` carries what has no field of its own: a day that recorded reads and not one unique
 * reader, sampled sketches, a run that adopted a cursor and stepped over everything before it.
 */
export function isUnhealthy(body: string): boolean {
  let parsed: unknown;
  try {
    // The body is ours and is always JSON, except when it is not: an infrastructure error page
    // upstream of the handler arrives here as HTML with a 200 the platform generated. That cannot
    // be prevented from this side, and it is not what this function is for, so it reads as healthy
    // and the line is logged verbatim for whoever is looking.
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  // `null` is valid JSON and would be dereferenced below. Reading a health signal must not be the
  // thing that throws: it runs inside `ctx.waitUntil`, which swallows it, so the outcome would be
  // logged nowhere at all.
  if (typeof parsed !== "object" || parsed === null) return false;
  const outcome = parsed as CronOutcome;
  const nonEmpty = (value: unknown): boolean => Array.isArray(value) && value.length > 0;
  const said = (value: unknown): boolean => typeof value === "string" && value.length > 0;
  return (
    nonEmpty(outcome.failed) ||
    nonEmpty(outcome.abandonedDays) ||
    said(outcome.abandonedBefore) ||
    said(outcome.partitionError) ||
    said(outcome.rotationNotice) ||
    nonEmpty(outcome.warnings) ||
    UNHEALTHY_PERTURB_STATES.some((state) => outcome.perturbSecretState === state) ||
    outcome.waitingForRollup === true ||
    (typeof outcome.lagDays === "number" && outcome.lagDays > 1)
  );
}

// Triggers one drain chunk on the main app. Returns whether the call succeeded,
// so the queue can retry a failed delivery.
async function drainOne(env: Env, gitSourceId: string): Promise<boolean> {
  const url = `${env.DOCOLIN_BASE_URL}/api/sync/drain`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.CRON_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ gitSourceId }),
    });
  } catch (err) {
    console.error(
      `queue: drain ${gitSourceId} threw: ${err instanceof Error ? err.message : "unknown error"}`,
    );
    return false;
  }
  if (!res.ok) {
    const body = await safeText(res);
    console.error(`queue: drain ${gitSourceId} returned ${String(res.status)}: ${body}`);
    return false;
  }
  return true;
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "<no body>";
  }
}
