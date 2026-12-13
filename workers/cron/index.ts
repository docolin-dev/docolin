import { DurableObject } from "cloudflare:workers";
import { Accumulator } from "../../src/lib/server/analytics/accumulator/core";

import { probe } from "./canary";
interface Env {
  ANALYTICS_CANARY_SECRET?: string;
  DOCOLIN_BASE_URL: string;
  CRON_SECRET: string;
  ANALYTICS_DO_INSTANCE?: string;
  ANALYTICS_DO_RECOVERY_FENCE?: string;
  ANALYTICS_CRON_ENABLED?: string;
  ANALYTICS_EXPORT_ENABLED?: string;
  ANALYTICS_ACCUMULATOR: DurableObjectNamespace<AnalyticsAccumulator>;
  CF_VERSION_METADATA: { id: string };
}

export class AnalyticsAccumulator extends DurableObject<Env> {
  private readonly core: Accumulator;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new Accumulator(
      {
        exec: (q, ...params) => ctx.storage.sql.exec(q, ...params).toArray(),
        transactionSync: (fn) => ctx.storage.transactionSync(fn),
        getDatabaseSizeBytes: () => ctx.storage.sql.databaseSize,
      },
      ctx.id.toString(),
      env.ANALYTICS_DO_RECOVERY_FENCE,
    );
  }
  getStatus(...args: Parameters<Accumulator["getStatus"]>): ReturnType<Accumulator["getStatus"]> {
    return this.core.getStatus(...args);
  }
  getRecoveryOp(
    ...args: Parameters<Accumulator["getRecoveryOp"]>
  ): ReturnType<Accumulator["getRecoveryOp"]> {
    return this.core.getRecoveryOp(...args);
  }
  activate(...args: Parameters<Accumulator["activate"]>): ReturnType<Accumulator["activate"]> {
    return this.core.activate(...args);
  }
  setRecoveryHold(
    ...args: Parameters<Accumulator["setRecoveryHold"]>
  ): ReturnType<Accumulator["setRecoveryHold"]> {
    return this.core.setRecoveryHold(...args);
  }
  completeRecovery(
    ...args: Parameters<Accumulator["completeRecovery"]>
  ): ReturnType<Accumulator["completeRecovery"]> {
    return this.core.completeRecovery(...args);
  }
  fold(...args: Parameters<Accumulator["fold"]>): ReturnType<Accumulator["fold"]> {
    return this.core.fold(...args);
  }
  updateCapacityCaps(
    ...args: Parameters<Accumulator["updateCapacityCaps"]>
  ): ReturnType<Accumulator["updateCapacityCaps"]> {
    return this.core.updateCapacityCaps(...args);
  }
  pruneExpiredDays(
    ...args: Parameters<Accumulator["pruneExpiredDays"]>
  ): ReturnType<Accumulator["pruneExpiredDays"]> {
    return this.core.pruneExpiredDays(...args);
  }
  sealDay(...args: Parameters<Accumulator["sealDay"]>): ReturnType<Accumulator["sealDay"]> {
    return this.core.sealDay(...args);
  }
  readPage(...args: Parameters<Accumulator["readPage"]>): ReturnType<Accumulator["readPage"]> {
    return this.core.readPage(...args);
  }
  ackFlushedDay(
    ...args: Parameters<Accumulator["ackFlushedDay"]>
  ): ReturnType<Accumulator["ackFlushedDay"]> {
    return this.core.ackFlushedDay(...args);
  }
}

async function analyticsTick(
  env: Env,
  scheduledStartedAtMs: number,
  scheduled: number,
): Promise<void> {
  if (env.ANALYTICS_CRON_ENABLED !== "true" || !env.CRON_SECRET) return;
  try {
    const origin = env.DOCOLIN_BASE_URL;
    if (origin !== "https://docolin.com" && origin !== "http://localhost:8787") {
      console.error("canary_misconfigured");
      return;
    }
    const outcome = await probe(env, scheduled);
    const response = await fetch(env.DOCOLIN_BASE_URL + "/api/cron/rollup-stats", {
      method: "POST",
      headers: { Authorization: "Bearer " + env.CRON_SECRET, "Content-Type": "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify({ scheduledStartedAtMs, ...outcome }),
    });
    if (!response.ok) console.error("analytics rollup", response.status);
    if (env.ANALYTICS_EXPORT_ENABLED === "true" && new Date(scheduled).getUTCHours() === 6) {
      const published = await fetch(origin + "/api/cron/export-analytics", {
        method: "POST",
        headers: { Authorization: "Bearer " + env.CRON_SECRET, "Content-Type": "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(45000),
        body: "{}",
      });
      if (!published.ok) console.error("analytics export", published.status);
    }
  } catch {
    console.error("analytics rollup unavailable");
  }
}

// Body of a sync-queue message (mirrors src/lib/sync/queue.ts in the main app):
// which git source to drain. The job state itself lives in the sync_jobs row.
interface SyncQueueMessage {
  gitSourceId: string;
}

// The cron jobs fired each tick. sync pulls fresh content; recompute-scores
// refreshes Pango scores from the stamps ledger; embed-versions fills in the
// dense search vectors for newly latest versions.
const CRON_PATHS = ["/api/cron/sync", "/api/cron/recompute-scores", "/api/cron/embed-versions"];

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const headers = { "Cache-Control": "private, no-store" };
    const fail = (status: number): Response => new Response(null, { status, headers });
    if (new URL(req.url).pathname !== "/health/analytics-do") return fail(404);
    if (req.method !== "GET") return fail(405);
    if (!env.CRON_SECRET || !env.ANALYTICS_DO_INSTANCE) return fail(503);
    const enc = new TextEncoder();
    const got = enc.encode(req.headers.get("Authorization") ?? ""),
      want = enc.encode("Bearer " + env.CRON_SECRET);
    if (got.length !== want.length || !crypto.subtle.timingSafeEqual(got, want)) return fail(401);
    try {
      const ns = env.ANALYTICS_ACCUMULATOR;
      const id = ns.idFromName(env.ANALYTICS_DO_INSTANCE);
      const status = await ns.get(id, { locationHint: "weur" }).getStatus();
      if (status.doObjectIdHex !== id.toString()) return fail(503);
      return Response.json(
        {
          ...status,
          versionId: env.CF_VERSION_METADATA.id,
          cronEnabled: env.ANALYTICS_CRON_ENABLED === "true",
        },
        { headers },
      );
    } catch {
      return fail(503);
    }
  },
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(
      Promise.allSettled([
        analyticsTick(env, Date.now(), _event.scheduledTime),
        ...CRON_PATHS.map((path) => triggerCron(env, path)),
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

async function triggerCron(env: Env, path: string): Promise<void> {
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
    return;
  }

  if (!res.ok) {
    const body = await safeText(res);
    console.error(`cron: ${url} returned ${String(res.status)} ${res.statusText}: ${body}`);
    return;
  }

  const body = await safeText(res);
  console.log(`cron: ${url} OK: ${body}`);
}

// Triggers one drain chunk on the main app. Returns whether the call succeeded;
// the app itself re-enqueues a follow-up message while work remains, so we only
// need to fire one chunk and report delivery so the queue can retry on failure.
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
