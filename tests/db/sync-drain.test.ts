import { expect, mock, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import { context, gate, withJob } from "./sync-fixture";

const { syncJobs } = await import("../../src/lib/server/db/schema");
const run = await import("../../src/lib/sync/run");
const { drainSyncJob } = await import("../../src/lib/sync/job");
const purge = await import("../../src/lib/sync/cache-purge");
const { POST } = await import("../../src/routes/api/sync/drain/+server");
const environment = await import("../../src/lib/server/env");

// Interleave two drains at their network waits on one transaction-local job.
// Expire the first lease in SQL instead of sleeping for 90 seconds.
for (const outcome of ["save", "failure", "terminal failure"]) {
  test(
    "reclaimed sync ignores a stale planner on " + outcome,
    async () => {
      await withJob(async (tx, source, project) => {
        const first = gate(),
          release = gate(),
          validated = gate(),
          resume = gate();
        if (outcome === "terminal failure") await tx.update(syncJobs).set({ attempts: 4 });
        const a = context(source, project, "A", "docs", async () => {
          first.open();
          await release.ready;
          if (outcome !== "save") throw Error("old request failed");
        });
        const b = context(source, project, "B", "docs", () => Promise.resolve());
        const load = spyOn(run, "loadSyncContext")
          .mockResolvedValueOnce({ ctx: a, lastSyncedCommit: null })
          .mockResolvedValue({ ctx: b, lastSyncedCommit: null });
        const validate = spyOn(run, "validatePlanBatch").mockResolvedValue(undefined);
        const count = spyOn(run, "planErrorCount").mockImplementation(async () => {
          validated.open();
          await resume.ready;
          return 0;
        });
        const processBatch = spyOn(run, "processPlanBatch").mockResolvedValue({
          counts: run.ZERO_COUNTS,
          changedPaths: [],
        });
        try {
          const old = drainSyncJob(source, a.bucket);
          await Promise.race([
            first.ready,
            old.then(() => {
              throw Error("A did not reach config");
            }),
          ]);
          await tx.execute(
            sql`update sync_jobs set lease_until=now()-interval '1 second', requested_at=clock_timestamp(), attempts=0`,
          );
          expect(await drainSyncJob(source, b.bucket)).toEqual({ more: true });
          const validation = drainSyncJob(source, b.bucket);
          await Promise.race([
            validated.ready,
            validation.then(() => {
              throw Error("B did not reach validation");
            }),
          ]);
          const [claimed] = await tx.select().from(syncJobs);
          release.open();
          const late = await old;
          const [after] = await tx.select().from(syncJobs);
          resume.open();
          await validation;
          const [processing] = await tx.select().from(syncJobs);
          await drainSyncJob(source, b.bucket);
          expect(processBatch.mock.calls.map(([, plan]) => plan.targetSha)).toEqual(["B"]);
          expect(processing.plan?.targetSha).toBe("B");
          expect(processing.phase).toBe("processing");
          expect(after).toEqual(claimed);
          expect(late.more).toBe(false);
          expect(validate.mock.calls[0][1].targetSha).toBe("B");
        } finally {
          release.open();
          resume.open();
          load.mockRestore();
          validate.mockRestore();
          count.mockRestore();
          processBatch.mockRestore();
        }
      });
    },
    30000,
  );
}

test("reclaimed sync keeps its new lease even when both workers are still planning", async () => {
  await withJob(async (tx, source, project) => {
    const first = gate(),
      second = gate(),
      resumeA = gate(),
      resumeB = gate();
    const a = context(source, project, "A", "docs", () => {
      first.open();
      return resumeA.ready;
    });
    const b = context(source, project, "B", "docs", () => {
      second.open();
      return resumeB.ready;
    });
    const load = spyOn(run, "loadSyncContext")
      .mockResolvedValueOnce({ ctx: a, lastSyncedCommit: null })
      .mockResolvedValue({ ctx: b, lastSyncedCommit: null });
    try {
      const old = drainSyncJob(source, a.bucket);
      await first.ready;
      await tx.execute(sql`update sync_jobs set lease_until=now()-interval '1 second'`);
      const replacement = drainSyncJob(source, b.bucket);
      await second.ready;
      const [owner] = await tx.select().from(syncJobs);
      resumeA.open();
      const stale = await old;
      const [after] = await tx.select().from(syncJobs);
      resumeB.open();
      expect(await replacement).toEqual({ more: true });
      expect(stale.more).toBe(false);
      expect(owner.phase).toBe("pending");
      expect(after).toEqual(owner);
      expect((await tx.select().from(syncJobs))[0].plan?.targetSha).toBe("B");
    } finally {
      resumeA.open();
      resumeB.open();
      load.mockRestore();
    }
  });
}, 30000);

for (const outcome of ["success", "config failure", "queue failure"]) {
  test(
    "queued Mintlify purge starts after lease release and queue attempt on " + outcome,
    async () => {
      await withJob(async (tx, source, project) => {
        const ctx = context(source, project, "A", null, () =>
          outcome === "config failure"
            ? Promise.reject(Error("config unavailable"))
            : Promise.resolve(),
        );
        const load = spyOn(run, "loadSyncContext").mockResolvedValue({
          ctx,
          lastSyncedCommit: null,
        });
        const keys = Array.from(
          { length: 600 },
          (_, i) => "https://example.org/stats/" + String(i),
        );
        const capture = spyOn(purge, "captureRootStatsUrls").mockResolvedValue(keys);
        const started = gate(),
          release = gate();
        const order: string[] = [];
        const flush = spyOn(purge, "purgeCacheUrls").mockImplementation(async () => {
          order.push("purge");
          started.open();
          await release.ready;
          return true;
        });
        const env = spyOn(environment, "requireEnv").mockReturnValue("fixture");
        const waits: Promise<unknown>[] = [];
        try {
          const event = {
            request: new Request("https://example.org/api/sync/drain", {
              method: "POST",
              headers: { authorization: "Bearer fixture" },
              body: JSON.stringify({ gitSourceId: source }),
            }),
            platform: {
              env: {
                MEDIA_BUCKET: ctx.bucket,
                SYNC_QUEUE: {
                  send: () => {
                    order.push("queue");
                    return outcome === "queue failure"
                      ? Promise.reject(Error("queue unavailable"))
                      : Promise.resolve();
                  },
                },
              },
              context: { waitUntil: (p: Promise<unknown>) => waits.push(p) },
            },
          } as unknown as Parameters<typeof POST>[0];
          const response = Promise.resolve(POST(event)).catch((error: unknown) => error);
          await Promise.race([
            started.ready,
            response.then(() => {
              if (!order.includes("purge")) throw Error("Missing purge");
            }),
          ]);
          const [atPurge] = await tx.select().from(syncJobs);
          release.open();
          const result = await response;
          await Promise.all(waits);
          expect(atPurge.leaseUntil).toBeNull();
          expect(atPurge.phase).toBe(outcome === "config failure" ? "pending" : "validating");
          expect(order).toEqual(["queue", "purge"]);
          expect(waits).toHaveLength(1);
          expect(flush.mock.calls[0][0]).toEqual(keys);
          if (outcome === "queue failure") expect(result).toEqual(Error("queue unavailable"));
          else expect(result).toBeInstanceOf(Response);
        } finally {
          release.open();
          load.mockRestore();
          capture.mockRestore();
          flush.mockRestore();
          env.mockRestore();
        }
      });
    },
    30000,
  );
}

for (const outcome of ["completed", "failed"]) {
  test(
    "a newer push is requeued after the plan " + outcome,
    async () => {
      await withJob(async (tx, source, project) => {
        const ctx = context(source, project, "A", "docs", () => Promise.resolve());
        const load = spyOn(run, "loadSyncContext").mockResolvedValue({
          ctx,
          lastSyncedCommit: null,
        });
        const plan = spyOn(run, "buildPlan").mockImplementation(async () => {
          await tx.execute(
            sql`update sync_jobs set requested_at=requested_at+interval '1 second', attempts=0`,
          );
          if (outcome === "failed") throw Error("old plan failed");
          return {
            kind: "terminal",
            outcome: { status: "synced", commit: null },
          };
        });
        const env = spyOn(environment, "requireEnv").mockReturnValue("fixture");
        const send = mock(() => Promise.resolve());
        try {
          const response = await POST({
            request: new Request("https://example.org/api/sync/drain", {
              method: "POST",
              headers: { authorization: "Bearer fixture" },
              body: JSON.stringify({ gitSourceId: source }),
            }),
            platform: { env: { MEDIA_BUCKET: ctx.bucket, SYNC_QUEUE: { send } } },
          } as unknown as Parameters<typeof POST>[0]);
          expect((await tx.select().from(syncJobs))[0]).toMatchObject({
            phase: "pending",
            leaseUntil: null,
            plan: null,
            attempts: 0,
          });
          expect(send).toHaveBeenCalledTimes(1);
          expect(send).toHaveBeenCalledWith({ gitSourceId: source });
          expect(await response.json()).toEqual({ more: true });
        } finally {
          env.mockRestore();
          plan.mockRestore();
          load.mockRestore();
        }
      });
    },
    30000,
  );
}
