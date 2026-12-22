import { expect, mock, spyOn, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { ModeBase } from "../../src/lib/sync/run";
import { context, gate, withJob, type Tx } from "./sync-fixture";

const { gitSources, inboxMessages, syncFileErrors, syncJobs } =
  await import("../../src/lib/server/db/schema");
const run = await import("../../src/lib/sync/run");
const { drainSyncJob, enqueueSync } = await import("../../src/lib/sync/job");
const { POST: runCron } = await import("../../src/routes/api/cron/sync/+server");
const rendererPurge = await import("../../src/lib/server/renderer-purge");
const environment = await import("../../src/lib/server/env");
const cachePurge = await import("../../src/lib/sync/cache-purge");

const bucket = {} as Parameters<typeof drainSyncJob>[1];
const TIMEOUT_MS = 30_000;

async function killWorker(tx: Tx): Promise<void> {
  await tx.execute(sql`update sync_jobs set lease_until=now()-interval '1 second'`);
}

async function createOwner(tx: Tx, project: string): Promise<string> {
  const owner = crypto.randomUUID(),
    org = crypto.randomUUID();
  await tx.execute(sql`create temp table users(id uuid,deleted_at timestamptz) on commit drop`);
  await tx.execute(
    sql`create temp table orgs(id uuid,slug text,admin_user_id uuid,deleted_at timestamptz) on commit drop`,
  );
  await tx.execute(
    sql`create temp table projects(id uuid,slug text,display_name text,owner_org_id uuid,source_mode text,created_at timestamptz,deleted_at timestamptz) on commit drop`,
  );
  await tx.execute(
    sql`create temp table inbox_messages(like public.inbox_messages including defaults) on commit drop`,
  );
  await tx.execute(sql`insert into users values(${owner})`);
  await tx.execute(sql`insert into orgs values(${org},'org',${owner})`);
  await tx.execute(sql`insert into projects values(${project},'proj','Proj',${org},'git',now())`);
  return owner;
}

test(
  "a sync whose worker is killed every time gives up after five tries",
  async () => {
    await withJob(async (tx, source) => {
      const load = spyOn(run, "loadSyncContext");
      try {
        for (let kill = 1; kill <= 5; kill++) {
          const started = gate();
          // A killed worker never returns, so its drain is left hanging here too.
          load.mockImplementationOnce(() => {
            started.open();
            return new Promise(() => undefined);
          });
          void drainSyncJob(source, bucket);
          await started.ready;
          expect((await tx.select().from(syncJobs))[0].attempts).toBe(kill);
          await killWorker(tx);
        }
        expect(await drainSyncJob(source, bucket)).toEqual({ more: false });
        expect(load).toHaveBeenCalledTimes(5);
        expect(await tx.select().from(syncJobs)).toEqual([]);
        const [state] = await tx
          .select({ status: gitSources.syncStatus, failingSince: gitSources.failingSince })
          .from(gitSources);
        expect(state.status).toBe("error");
        expect(state.failingSince).toBeInstanceOf(Date);
      } finally {
        load.mockRestore();
      }
    });
  },
  TIMEOUT_MS,
);

test(
  "a job survives until its failure is saved",
  async () => {
    await withJob(async (tx, source) => {
      await tx.update(syncJobs).set({ attempts: 5 });
      await tx.execute(
        sql`alter table git_sources add constraint no_error check (sync_status <> 'error')`,
      );
      expect(await drainSyncJob(source, bucket).catch(() => "failed")).toBe("failed");
      expect(await tx.select().from(syncJobs)).toHaveLength(1);

      await tx.execute(sql`alter table git_sources drop constraint no_error`);
      await killWorker(tx);
      expect(await drainSyncJob(source, bucket)).toEqual({ more: false });
      expect(await tx.select().from(syncJobs)).toEqual([]);
      const [state] = await tx.select({ status: gitSources.syncStatus }).from(gitSources);
      expect(state.status).toBe("error");
    });
  },
  TIMEOUT_MS,
);

test(
  "a job never exists without its source being marked as syncing",
  async () => {
    await withJob(async (tx, _source, project) => {
      await tx.delete(syncJobs);
      await tx.execute(
        sql`alter table git_sources add constraint no_syncing check (sync_status <> 'syncing')`,
      );
      const send = mock(() => Promise.resolve());
      const queue = { send } as unknown as Parameters<typeof enqueueSync>[1]["queue"];
      const result = await enqueueSync(project, { queue, bucket }).catch(() => "failed");
      expect(result).toBe("failed");
      expect(await tx.select().from(syncJobs)).toEqual([]);
      expect(send).not.toHaveBeenCalled();
    });
  },
  TIMEOUT_MS,
);

for (const outcome of ["failure", "success"]) {
  test(
    `a late ${outcome} from a worker that lost its job changes nothing`,
    async () => {
      await withJob(async (tx, source, project) => {
        const started = gate(),
          release = gate();
        const ctx = context(source, project, "A", "docs", () => Promise.resolve());
        ctx.forge.fetchCompare = async () => {
          started.open();
          await release.ready;
          return outcome === "failure"
            ? { ok: false, reason: "network_error", message: "offline" }
            : {
                ok: true,
                value: {
                  status: "identical",
                  commits: [],
                  files: [],
                  resolvedSha: "base",
                  truncated: false,
                },
              };
        };
        const load = spyOn(run, "loadSyncContext").mockResolvedValue({
          ctx,
          lastSyncedCommit: "base",
        });
        try {
          await tx.update(syncJobs).set({ force: false });
          const late = drainSyncJob(source, bucket);
          await started.ready;
          // Another worker took over the job and saved its own result.
          await tx.execute(sql`update sync_jobs set lease_until=now()+interval '1 hour'`);
          const paused = outcome === "success" ? new Date() : null;
          await tx.update(gitSources).set({
            syncStatus: paused ? "error" : "idle",
            failingSince: paused,
            pausedAt: paused,
          });
          const before = await tx.execute(sql`select * from git_sources`);
          release.open();
          expect(await late).toEqual({ more: false });
          expect((await tx.execute(sql`select * from git_sources`)).rows).toEqual(before.rows);
          expect(await tx.select().from(syncJobs)).toHaveLength(1);
        } finally {
          release.open();
          load.mockRestore();
        }
      });
    },
    TIMEOUT_MS,
  );
}

/** Puts the job in the middle of a plan for commit A, with a push that arrived later. */
async function planWithNewerPush(
  tx: Tx,
  phase: "validating" | "processing" | "finalizing",
  attempts: number,
): Promise<void> {
  await tx.update(syncJobs).set({
    phase,
    plan: {
      isInitial: false,
      targetSha: "A",
      baseSha: "base",
      versionTag: null,
      mintlify: null,
      deletes: [],
      renameOlds: [],
      renamedCount: 0,
      processedSeed: ["docs/guide.md"],
      changedSitemaps: [],
      configChanged: false,
    },
    pending: ["docs/guide.md"],
    plannedAt: new Date(Date.now() - 60_000),
    requestedAt: new Date(),
    attempts,
  });
}

const replanned = { phase: "pending", plan: null, attempts: 0, leaseUntil: null };
for (const { name, phase, attempts, expected } of [
  {
    // Planning already moved renamed docos, so this plan has to finish too.
    name: "an error while validating finishes the older plan first",
    phase: "validating",
    attempts: 0,
    expected: { phase: "validating", plan: { targetSha: "A" }, attempts: 1, leaseUntil: null },
  },
  {
    name: "an error while publishing finishes the older plan first",
    phase: "processing",
    attempts: 0,
    expected: { phase: "processing", plan: { targetSha: "A" }, attempts: 1, leaseUntil: null },
  },
  {
    name: "five killed workers start the newer push",
    phase: "processing",
    attempts: 5,
    expected: replanned,
  },
] as const) {
  test(
    name,
    async () => {
      await withJob(async (tx, source, project) => {
        await planWithNewerPush(tx, phase, attempts);
        const load = spyOn(run, "loadSyncContext").mockResolvedValue({
          ctx: context(source, project, "A", "docs", () => Promise.resolve()),
          lastSyncedCommit: "base",
        });
        const validate = spyOn(run, "validatePlanBatch").mockRejectedValue(Error("broken"));
        const processBatch = spyOn(run, "processPlanBatch").mockRejectedValue(Error("broken"));
        try {
          expect(await drainSyncJob(source, bucket)).toEqual({ more: true });
          expect(await tx.select().from(syncJobs)).toMatchObject([expected]);
        } finally {
          load.mockRestore();
          validate.mockRestore();
          processBatch.mockRestore();
        }
      });
    },
    TIMEOUT_MS,
  );
}

test(
  "a file that can't be downloaded again is retried, and never counts as synced",
  async () => {
    await withJob(async (tx, source, project) => {
      await tx.execute(
        sql`create temp table sync_file_errors(like public.sync_file_errors including defaults including indexes) on commit drop`,
      );
      await planWithNewerPush(tx, "processing", 0);
      const now = new Date();
      await tx.update(syncJobs).set({ plannedAt: now, requestedAt: now });
      await tx
        .update(gitSources)
        .set({ lastSyncedCommit: "base", failingSince: now, pausedAt: now });
      const ctx = context(source, project, "A", "docs", () => Promise.resolve());
      ctx.forge.fetchFile = () =>
        Promise.resolve({ ok: false, reason: "network_error", message: "offline" });
      const load = spyOn(run, "loadSyncContext").mockResolvedValue({
        ctx,
        lastSyncedCommit: "base",
      });
      try {
        for (let attempt = 1; attempt < 5; attempt++) {
          expect(await drainSyncJob(source, bucket)).toEqual({ more: true });
          expect(await tx.select().from(syncJobs)).toMatchObject([
            { phase: "processing", pending: ["docs/guide.md"], attempts: attempt },
          ]);
        }
        expect(await drainSyncJob(source, bucket)).toEqual({ more: false });
        const [state] = await tx
          .select({
            status: gitSources.syncStatus,
            commit: gitSources.lastSyncedCommit,
            pausedAt: gitSources.pausedAt,
          })
          .from(gitSources);
        expect(state).toEqual({ status: "error", commit: "base", pausedAt: now });
        // The project page names the file.
        expect(await tx.select().from(syncFileErrors)).toMatchObject([
          { filePath: "docs/guide.md", errorCode: "fetch_failed" },
        ]);
      } finally {
        load.mockRestore();
      }
    });
  },
  TIMEOUT_MS,
);

test(
  "a sync finishes when every batch fails once, without repeating finished batches",
  async () => {
    await withJob(async (tx, source, project) => {
      await planWithNewerPush(tx, "processing", 0);
      const files = Array.from({ length: 24 }, (_, i) => `docs/${String(i)}.md`);
      const now = new Date();
      await tx.update(syncJobs).set({ pending: files, plannedAt: now, requestedAt: now });
      const load = spyOn(run, "loadSyncContext").mockResolvedValue({
        ctx: context(source, project, "A", "docs", () => Promise.resolve()),
        lastSyncedCommit: "base",
      });
      const failed = new Set<string>();
      const published: string[] = [];
      const processBatch = spyOn(run, "processPlanBatch").mockImplementation(
        (_ctx, _plan, paths) => {
          if (!failed.has(paths[0])) {
            failed.add(paths[0]);
            return Promise.reject(Error("offline"));
          }
          published.push(...paths);
          return Promise.resolve({
            counts: { ...run.ZERO_COUNTS, updated: paths.length },
            changedPaths: paths,
          });
        },
      );
      try {
        // Six batches of four files. Each step but the last ends on a batch's first try.
        for (let step = 1; step <= 7; step++) {
          expect(await drainSyncJob(source, bucket)).toEqual({ more: true });
        }
        expect(published).toEqual(files);
        expect(await tx.select().from(syncJobs)).toMatchObject([
          {
            phase: "finalizing",
            plan: { targetSha: "A" },
            pending: [],
            changedPaths: files,
            counts: { updated: files.length },
            attempts: 0,
          },
        ]);
      } finally {
        load.mockRestore();
        processBatch.mockRestore();
      }
    });
  },
  TIMEOUT_MS,
);

test(
  "a finished sync is saved even when a newer push is waiting",
  async () => {
    await withJob(async (tx, source, project) => {
      await planWithNewerPush(tx, "finalizing", 0);
      const longAgo = new Date(Date.now() - 40 * 86_400_000);
      await tx.update(gitSources).set({
        syncStatus: "syncing",
        lastSyncedCommit: "base",
        failingSince: longAgo,
        pausedAt: longAgo,
      });
      const load = spyOn(run, "loadSyncContext").mockResolvedValue({
        ctx: context(source, project, "A", "docs", () => Promise.resolve()),
        lastSyncedCommit: "base",
      });
      const finalize = spyOn(run, "finalizePlan").mockResolvedValue(undefined);
      const purge = spyOn(cachePurge, "purgeCacheEverything").mockResolvedValue(true);
      try {
        expect(await drainSyncJob(source, bucket)).toEqual({ more: true });
        expect(await tx.select().from(syncJobs)).toMatchObject([replanned]);
        // The pause is over, so the note has to leave every cached page.
        expect(purge).toHaveBeenCalledTimes(1);
        const [state] = await tx
          .select({
            status: gitSources.syncStatus,
            commit: gitSources.lastSyncedCommit,
            failingSince: gitSources.failingSince,
            pausedAt: gitSources.pausedAt,
          })
          .from(gitSources);
        expect(state).toEqual({
          status: "syncing",
          commit: "A",
          failingSince: null,
          pausedAt: null,
        });

        // A sync that works without a pause before it leaves the cache alone.
        load.mockResolvedValue({ terminal: { status: "synced", commit: null } });
        expect(await drainSyncJob(source, bucket)).toEqual({ more: false });
        expect(purge).toHaveBeenCalledTimes(1);
      } finally {
        load.mockRestore();
        finalize.mockRestore();
        purge.mockRestore();
      }
    });
  },
  TIMEOUT_MS,
);

test(
  "a push only resets the tries of a job that has no plan yet, and always counts as newer",
  async () => {
    await withJob(async (tx, _source, project) => {
      const queue = { send: () => Promise.resolve() } as unknown as Parameters<
        typeof enqueueSync
      >[1]["queue"];
      await planWithNewerPush(tx, "processing", 3);
      // Another push that was handled first but carries a later time.
      const latest = new Date(Date.now() + 5_000);
      await tx.update(syncJobs).set({ requestedAt: latest });
      await enqueueSync(project, { queue, bucket });
      const [planned] = await tx.select().from(syncJobs);
      expect(planned.attempts).toBe(3);
      expect(planned.requestedAt.getTime()).toBeGreaterThan(latest.getTime());

      await tx.update(syncJobs).set({ phase: "pending", plan: null });
      await enqueueSync(project, { queue, bucket });
      expect((await tx.select().from(syncJobs))[0].attempts).toBe(0);
    });
  },
  TIMEOUT_MS,
);

test(
  "a project recreated while its old job ends keeps its new sync",
  async () => {
    await withJob(async (tx, source) => {
      await tx.update(syncJobs).set({ force: false });
      const load = spyOn(run, "loadSyncContext").mockImplementation(async () => {
        await tx.execute(
          sql`update sync_jobs set force=true, requested_at=requested_at+interval '1 second'`,
        );
        return { terminal: null };
      });
      try {
        expect(await drainSyncJob(source, bucket)).toEqual({ more: true });
        expect(await tx.select().from(syncJobs)).toMatchObject([{ ...replanned, force: true }]);
      } finally {
        load.mockRestore();
      }
    });
  },
  TIMEOUT_MS,
);

test(
  "the cron starts a sync once it is due, never before, and never while paused",
  async () => {
    await withJob(async (tx, _source, project) => {
      await createOwner(tx, project);
      const env = spyOn(environment, "requireEnv").mockReturnValue("fixture");
      const flush = spyOn(rendererPurge, "purgeOnRendererChange").mockResolvedValue(undefined);
      const scheduledWhen = async (
        nextSyncAt: Date | null,
        pausedAt: Date | null,
      ): Promise<number> => {
        await tx.delete(syncJobs);
        await tx.update(gitSources).set({ nextSyncAt, pausedAt });
        const response = await runCron({
          request: new Request("https://example.org/api/cron/sync", {
            method: "POST",
            headers: { authorization: "Bearer fixture" },
          }),
          platform: {
            env: { MEDIA_BUCKET: bucket, SYNC_QUEUE: { send: () => Promise.resolve() } },
          },
        } as unknown as Parameters<typeof runCron>[0]);
        const { scheduled } = (await response.json()) as { scheduled: number };
        return scheduled;
      };
      const minutesFromNow = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);
      try {
        expect(await scheduledWhen(null, null)).toBe(1);
        expect(await scheduledWhen(minutesFromNow(-1), null)).toBe(1);
        expect(await scheduledWhen(minutesFromNow(2), null)).toBe(0);
        expect(await scheduledWhen(null, new Date())).toBe(0);
      } finally {
        env.mockRestore();
        flush.mockRestore();
      }
    });
  },
  TIMEOUT_MS,
);

test(
  "the owner is told once after a day of failures and once when the sync pauses",
  async () => {
    await withJob(async (tx, source, project) => {
      const owner = await createOwner(tx, project);
      const load = spyOn(run, "loadSyncContext").mockResolvedValue({
        ctx: {
          ...context(source, project, "A", "docs", () => Promise.resolve()),
          forge: {
            fetchTree: () =>
              Promise.resolve({ ok: false, reason: "not_found", message: "GitHub 404" }),
          },
        } as unknown as ModeBase,
        lastSyncedCommit: null,
      });
      const purge = spyOn(cachePurge, "purgeCacheEverything").mockResolvedValue(true);
      const failAfter = async (days: number): Promise<string[]> => {
        const failingSince = new Date(Date.now() - days * 86_400_000);
        await tx.update(gitSources).set({ failingSince });
        await tx.delete(syncJobs);
        await tx
          .insert(syncJobs)
          .values({ gitSourceId: source, projectId: project, requestedAt: new Date() });
        expect(await drainSyncJob(source, bucket)).toEqual({ more: false });
        const messages = await tx
          .select({
            userId: inboxMessages.userId,
            subject: inboxMessages.subject,
            body: inboxMessages.bodyMarkdown,
          })
          .from(inboxMessages);
        expect(messages.every((message) => message.userId === owner)).toBe(true);
        // Any org member can name a project, and the body is rendered as Markdown.
        expect(messages.filter((message) => message.body.includes("Proj"))).toEqual([]);
        return messages.map((message) => message.subject).sort();
      };
      try {
        await tx.execute(sql`update projects set deleted_at=now()`);
        expect(await failAfter(2)).toEqual([]);
        await tx.execute(sql`update projects set deleted_at=null`);
        await tx.update(gitSources).set({ failureNotifiedAt: null });

        expect(await failAfter(0.5)).toEqual([]);
        expect(await failAfter(2)).toEqual(["Proj isn't syncing"]);
        expect(await failAfter(3)).toEqual(["Proj isn't syncing"]);
        expect(purge).not.toHaveBeenCalled();
        expect(await failAfter(31)).toEqual(["Proj isn't syncing", "Sync paused for Proj"]);
        expect(await failAfter(32)).toEqual(["Proj isn't syncing", "Sync paused for Proj"]);
        // Only the pause itself puts the note on the project's pages.
        expect(purge).toHaveBeenCalledTimes(1);
        const [state] = await tx
          .select({ pausedAt: gitSources.pausedAt, nextSyncAt: gitSources.nextSyncAt })
          .from(gitSources);
        expect(state.pausedAt).toBeInstanceOf(Date);
        expect(state.nextSyncAt).toBeNull();
      } finally {
        load.mockRestore();
        purge.mockRestore();
      }
    });
  },
  TIMEOUT_MS,
);
