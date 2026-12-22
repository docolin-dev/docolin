import { and, eq, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Queue, R2Bucket } from "@cloudflare/workers-types";
import { dev } from "$app/environment";
import { db } from "$lib/server/db";
import { gitSources, syncJobs, type SyncJobPlan } from "$lib/server/db/schema";
import { purgeCacheEverything } from "./cache-purge";
import { recordSyncOutcome, type SyncOutcome } from "./outcome";
import type { SyncQueueMessage } from "./queue";
import {
  atomicGateMessage,
  buildPlan,
  finalizePlan,
  loadSyncContext,
  mergeCounts,
  planErrorCount,
  processPlanBatch,
  validatePlanBatch,
  ZERO_COUNTS,
  type SyncPlan,
  type SyncRunCounts,
} from "./run";

// A sync is chunked into a sync_jobs row that a drain loop advances one bounded
// chunk per invocation, so a large diff never evicts mid-run. enqueueSync is the
// single entry point for every trigger (webhook, resync, project-create, cron);
// it sends a durable queue message that the docolin-cron consumer turns into a
// drain of one chunk. The drain endpoint re-enqueues itself while work remains,
// and the cron backstop re-sends any job whose lease lapsed. No waitUntil: every
// trigger is an awaited queue send inside a real invocation, never fire-and-forget.

type SyncQueue = Queue<SyncQueueMessage>;

// How long a worker owns a job while draining one chunk. A lapsed lease means the
// worker died mid-chunk; the cron backstop reclaims it.
const LEASE_MS = 90_000;
// Wall-clock budget for processing files in one chunk, well under the Worker CPU
// cap. Remaining work continues in the next invocation.
const CHUNK_BUDGET_MS = 15_000;
// Files per processPlanBatch call. Small so a chunk overshoots the budget by at
// most one batch, and large enough to share the sitemap resolver cache.
const BATCH_SIZE = 4;
// Tries for one chunk before the job is marked error and dropped.
const MAX_ATTEMPTS = 5;

type SyncJobRow = typeof syncJobs.$inferSelect;

// ---------- enqueue ----------

export interface EnqueueOptions {
  force?: boolean;
  // Sync queue producer (platform.env.SYNC_QUEUE): a { gitSourceId } message is
  // the durable trigger the docolin-cron consumer drains. Undefined in `vite dev`
  // (no binding); the dev branch drains inline and never reads it.
  queue: SyncQueue | undefined;
  // R2 bucket, used only by the dev inline-drain fallback (no consumer runs in
  // `vite dev`).
  bucket: R2Bucket;
}

// Queues (or refreshes) a sync for a project's git source. Idempotent: a burst of
// pushes collapses to one job (PK on git_source_id) that re-plans to the latest
// HEAD. Cheap so a webhook / resync returns at once. A native project (no git
// source) is a no-op.
export async function enqueueSync(projectId: string, opts: EnqueueOptions): Promise<void> {
  const force = opts.force ?? false;
  const sources = await db
    .select({ id: gitSources.id })
    .from(gitSources)
    .where(eq(gitSources.projectId, projectId))
    .limit(1);
  if (sources.length === 0) return;
  const gitSourceId = sources[0].id;
  const now = new Date();

  // One transaction, like the end of a job in concludeOrReplan: a source is "syncing"
  // exactly as long as it has a job. Otherwise a paused source could be left on
  // "syncing" for good, because neither the cron nor Refresh would start it again.
  await db.transaction(async (tx) => {
    await tx
      .insert(syncJobs)
      .values({ gitSourceId, projectId, force, requestedAt: now })
      .onConflictDoUpdate({
        target: syncJobs.gitSourceId,
        set: {
          force: sql`${syncJobs.force} or ${force}`,
          // Always later than the last request, even if this one was held up, so a
          // running plan can't mistake it for a push it already covers.
          requestedAt: sql`greatest(excluded.requested_at, ${syncJobs.requestedAt} + interval '1 millisecond')`,
          // Before planning, a push gets its own tries. A plan that is already running
          // keeps its count, or frequent pushes would let it crash forever.
          attempts: sql`case when ${syncJobs.phase} = 'pending' then 0 else ${syncJobs.attempts} end`,
          updatedAt: now,
        },
      });
    await tx
      .update(gitSources)
      .set({ syncStatus: "syncing", updatedAt: now })
      .where(eq(gitSources.id, gitSourceId));
  });

  if (dev) {
    // No queue consumer runs in `vite dev`, so a sent message would never be
    // picked up. Drain inline (awaited) instead; prod always uses the queue.
    await drainInline(gitSourceId, opts.bucket);
    return;
  }
  if (!opts.queue) {
    // Unreachable in a real deploy: wrangler fails the deploy if the SYNC_QUEUE
    // producer points at a missing queue. Log instead of throwing so a webhook /
    // resync still returns; the job row stands for the cron backstop.
    console.error("sync: SYNC_QUEUE binding missing, job left for cron reclaim", { gitSourceId });
    return;
  }
  // Reliable, in-request send (never waitUntil); the docolin-cron consumer drives
  // the drain and the drain endpoint re-enqueues itself while work remains.
  await opts.queue.send({ gitSourceId });
}

// Dev only: with no queue consumer in `vite dev`, drain the whole job inside the
// request that enqueued it. Bounded so a logic bug can't spin forever.
async function drainInline(gitSourceId: string, bucket: R2Bucket): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const { more } = await drainSyncJob(gitSourceId, bucket);
    if (!more) return;
  }
  console.error("sync: inline drain hit its cap without completing", { gitSourceId });
}

// Cron backstop: re-enqueue every job whose lease is free or lapsed (a crashed
// worker mid-chunk, or a dropped queue message). Bounded per tick. Jobs actively
// draining hold an unexpired lease and are skipped.
export async function reclaimStalledJobs(queue: SyncQueue, limit: number): Promise<number> {
  const now = new Date();
  const stalled = await db
    .select({ gitSourceId: syncJobs.gitSourceId })
    .from(syncJobs)
    .where(or(isNull(syncJobs.leaseUntil), lt(syncJobs.leaseUntil, now)))
    .limit(limit);
  for (const row of stalled) {
    await queue.send({ gitSourceId: row.gitSourceId });
  }
  return stalled.length;
}

// ---------- drain ----------

// Advances one job by a single bounded chunk: claim the lease, run the current
// phase, persist progress. Returns whether more work remains so the caller (the
// drain endpoint) re-enqueues a follow-up message. The lease (one drain per
// source) plus commit-SHA-idempotent file processing make a crashed chunk safe
// to retry.
export async function drainSyncJob(
  gitSourceId: string,
  bucket: R2Bucket,
  deferredPurges?: string[][],
): Promise<{ more: boolean }> {
  const now = new Date();
  const claimed = await db
    .update(syncJobs)
    .set({
      leaseUntil: new Date(now.getTime() + LEASE_MS),
      // Counted before the work, because a worker that is killed can't count itself.
      attempts: sql`${syncJobs.attempts} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(syncJobs.gitSourceId, gitSourceId),
        or(isNull(syncJobs.leaseUntil), lt(syncJobs.leaseUntil, now)),
      ),
    )
    .returning();
  // No job, or another worker holds the lease (it re-enqueues when its chunk
  // finishes), so there is nothing for us to continue.
  if (claimed.length === 0) return { more: false };
  const job = claimed[0];
  // Every earlier try was killed before it could report a failure.
  if (job.attempts > MAX_ATTEMPTS) return { more: await giveUp(job) };

  try {
    return { more: await runDrainStep(job, bucket, deferredPurges) };
  } catch (err) {
    return { more: await handleDrainFailure(job, err) };
  }
}

// An expired worker can resume after another drain has claimed this source.
// Match the exact lease and phase returned by the claim, even on failure.
// A push may advance requestedAt without replacing the current owner.
function ownsClaim(job: SyncJobRow): ReturnType<typeof and> {
  if (!job.leaseUntil) throw Error("Missing sync job lease");
  return and(
    eq(syncJobs.gitSourceId, job.gitSourceId),
    eq(syncJobs.phase, job.phase),
    eq(syncJobs.leaseUntil, job.leaseUntil),
  );
}

async function saveStep(job: SyncJobRow, progress: Partial<SyncJobRow>): Promise<boolean> {
  const saved = await db
    .update(syncJobs)
    .set({ ...progress, leaseUntil: null, updatedAt: new Date() })
    .where(ownsClaim(job))
    .returning({ gitSourceId: syncJobs.gitSourceId });
  return saved.length > 0;
}

// Runs the phase the job is in and returns whether more work remains (so the
// caller self-kicks). Each call does at most one plan, one processing chunk, or
// one finalize.
async function runDrainStep(
  job: SyncJobRow,
  bucket: R2Bucket,
  deferredPurges?: string[][],
): Promise<boolean> {
  const loaded = await loadSyncContext(job.projectId, bucket);
  if ("terminal" in loaded) {
    return await concludeOrReplan(job, loaded.terminal);
  }
  const { lastSyncedCommit } = loaded;
  const ctx = { ...loaded.ctx, deferredPurges };

  if (job.phase === "pending") {
    const planned = await buildPlan(ctx, lastSyncedCommit, job.force);
    if (planned.kind === "terminal") return await concludeOrReplan(job, planned.outcome);
    const plan = planned.plan;
    const stored: SyncJobPlan = {
      isInitial: plan.isInitial,
      targetSha: plan.targetSha,
      baseSha: plan.baseSha,
      versionTag: plan.versionTag,
      mintlify: plan.mintlify,
      deletes: plan.deletes,
      renameOlds: plan.renameOlds,
      renamedCount: plan.renamedCount,
      processedSeed: plan.processedSeed,
      changedSitemaps: plan.changedSitemaps,
      configChanged: plan.configChanged,
    };
    // Seed the accumulated counts with the renames already done at plan time.
    const seedCounts: SyncRunCounts = { ...ZERO_COUNTS, renamed: plan.renamedCount };
    return await saveStep(job, {
      phase: plan.pending.length > 0 ? "validating" : "finalizing",
      plan: stored,
      pending: plan.pending,
      counts: countsToRecord(seedCounts),
      changedPaths: [],
      // The request watermark this plan was built for, NOT wall-clock plan
      // time: a push arriving during buildPlan advances requestedAt past this,
      // so finalize re-plans to the new HEAD instead of treating it as covered
      // and dropping it.
      plannedAt: job.requestedAt,
      attempts: 0,
    });
  }

  if (job.plan === null) {
    // Defensive: processing / finalizing imply a plan. Reset to re-plan.
    return await saveStep(job, { phase: "pending" });
  }

  if (job.phase === "validating") {
    // The atomic gate: validate the changed files in budget-bounded batches. No
    // versions are written here; a broken file blocks the whole sync.
    const plan = planFromJob(job.plan, job.pending);
    const remaining = [...job.pending];
    const deadline = Date.now() + CHUNK_BUDGET_MS;
    while (remaining.length > 0 && Date.now() < deadline) {
      const batchPaths = remaining.splice(0, BATCH_SIZE);
      await validatePlanBatch(ctx, plan, batchPaths);
    }
    if (remaining.length > 0) {
      // More to validate; persist the cursor and continue next chunk.
      return await saveStep(job, { pending: remaining, attempts: 0 });
    }
    // Whole set validated. If anything is broken, abort (write nothing, leave
    // lastSyncedCommit); a push that arrived during validation re-plans instead.
    const errorCount = await planErrorCount(job.projectId, plan.processedSeed);
    if (errorCount > 0) {
      return await concludeOrReplan(job, {
        status: "failed",
        message: atomicGateMessage(errorCount),
      });
    }
    // All clean: commit. Reset pending to the full upsert set for processing.
    return await saveStep(job, {
      phase: "processing",
      pending: plan.processedSeed,
      attempts: 0,
    });
  }

  if (job.phase === "processing") {
    const plan = planFromJob(job.plan, job.pending);
    const counts = countsFromJob(job.counts);
    const changedPaths = [...job.changedPaths];
    const remaining = [...job.pending];
    const deadline = Date.now() + CHUNK_BUDGET_MS;
    while (remaining.length > 0 && Date.now() < deadline) {
      try {
        const batch = await processPlanBatch(ctx, plan, remaining.slice(0, BATCH_SIZE));
        mergeCounts(counts, batch.counts);
        changedPaths.push(...batch.changedPaths);
      } catch (err) {
        // A download or a query can always fail. Save the batches before this one, so
        // that a retry doesn't repeat them. The next step starts with the failed batch
        // and gives it all its tries.
        if (remaining.length === job.pending.length) throw err;
        logDrainFailure(job, err);
        break;
      }
      remaining.splice(0, BATCH_SIZE);
    }
    const done = remaining.length === 0;
    return await saveStep(job, {
      phase: done ? "finalizing" : "processing",
      pending: remaining,
      counts: countsToRecord(counts),
      changedPaths,
      attempts: 0,
    });
  }

  // phase === "finalizing"
  const plan = planFromJob(job.plan, []);
  const counts = countsFromJob(job.counts);
  const changedPaths = [...job.changedPaths];
  await finalizePlan(ctx, plan, counts, changedPaths);
  return await concludeOrReplan(job, { status: "synced", commit: plan.targetSha });
}

function logDrainFailure(job: SyncJobRow, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  console.error("sync drain chunk failed", {
    gitSourceId: job.gitSourceId,
    phase: job.phase,
    attempts: job.attempts,
    detail,
  });
}

async function handleDrainFailure(job: SyncJobRow, err: unknown): Promise<boolean> {
  logDrainFailure(job, err);
  if (job.attempts >= MAX_ATTEMPTS) return await giveUp(job);
  // Transient failure: free the lease so the next kick / cron tick retries the same
  // step. A plan has to finish even if a newer push is waiting, because renames and
  // files may already be live: the next plan starts from the last finished commit, so
  // it would never remove a doco that only the unfinished one contained.
  return await saveStep(job, {});
}

async function giveUp(job: SyncJobRow): Promise<boolean> {
  return await concludeOrReplan(job, {
    status: "failed",
    message: "The sync failed repeatedly. Try resyncing, and report it if it keeps happening.",
  });
}

function planFromJob(stored: SyncJobPlan, pending: string[]): SyncPlan {
  return { ...stored, pending, mintlify: stored.mintlify as unknown as SyncPlan["mintlify"] };
}

function countsFromJob(c: Record<string, number | undefined>): SyncRunCounts {
  return {
    created: c.created ?? 0,
    updated: c.updated ?? 0,
    deleted: c.deleted ?? 0,
    renamed: c.renamed ?? 0,
  };
}

// An object literal so the named SyncRunCounts (no index signature) stores into
// the Record<string, number> jsonb column.
function countsToRecord(c: SyncRunCounts): Record<string, number> {
  return {
    created: c.created,
    updated: c.updated,
    deleted: c.deleted,
    renamed: c.renamed,
  };
}

// Ends a job and saves its outcome (null when the project is gone), in one
// transaction and only while this worker still owns the job. If a push arrived that
// the job doesn't cover, it re-plans instead so the new HEAD is picked up. The
// conditional delete is atomic, so a concurrent enqueue between the check and the
// delete can't be lost.
async function concludeOrReplan(job: SyncJobRow, outcome: SyncOutcome | null): Promise<boolean> {
  const { more, pauseChanged } = await db.transaction(async (tx) => {
    const deleted = await tx
      .delete(syncJobs)
      .where(and(ownsClaim(job), lte(syncJobs.requestedAt, coveredRequest(job))))
      .returning({ gitSourceId: syncJobs.gitSourceId });
    if (deleted.length > 0) {
      if (outcome === null) return { more: false, pauseChanged: false };
      return { more: false, pauseChanged: await recordSyncOutcome(tx, job.gitSourceId, outcome) };
    }

    const replanned = await tx
      .update(syncJobs)
      .set(resetToPendingSet())
      .where(ownsClaim(job))
      .returning({ gitSourceId: syncJobs.gitSourceId });
    if (replanned.length === 0) return { more: false, pauseChanged: false };
    // A failure no longer matters, but a success is live, and the next plan has to
    // start from its commit.
    if (outcome?.status !== "synced") return { more: true, pauseChanged: false };
    const pauseEnded = await recordSyncOutcome(tx, job.gitSourceId, outcome);
    await tx
      .update(gitSources)
      .set({ syncStatus: "syncing" })
      .where(eq(gitSources.id, job.gitSourceId));
    return { more: true, pauseChanged: pauseEnded };
  });
  // Every page of the project gains or loses its note. That is rare enough to clear the
  // whole cache instead of listing them. Only after the commit, or a page could be cached
  // again with the old state.
  if (pauseChanged) await purgeCacheEverything();
  return more;
}

// The newest request this job's work includes: the one its plan was built for, or
// the one it was claimed with while there is no plan yet.
function coveredRequest(job: SyncJobRow): Date {
  return job.plan === null ? job.requestedAt : (job.plannedAt ?? job.requestedAt);
}

// The reset that returns a job to the pending phase, discarding the stale plan
// and its cursors so the next drain re-plans from HEAD.
function resetToPendingSet(): {
  phase: "pending";
  plan: null;
  pending: string[];
  counts: Record<string, number>;
  changedPaths: string[];
  attempts: number;
  leaseUntil: null;
  updatedAt: Date;
} {
  return {
    phase: "pending",
    plan: null,
    pending: [],
    counts: {},
    changedPaths: [],
    attempts: 0,
    leaseUntil: null,
    updatedAt: new Date(),
  };
}
