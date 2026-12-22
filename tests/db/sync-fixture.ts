import { mock } from "bun:test";
import { sql } from "drizzle-orm";
import type { ModeBase } from "../../src/lib/sync/run";
import { getVerifiedTestDatabaseUrl } from "../../scripts/verify-db-test-preload";

void mock.module("$env/dynamic/private", () => ({ env: {} }));
void mock.module("$app/environment", () => ({
  dev: false,
  browser: false,
  building: false,
  version: "test",
}));
const { createRequestDb, runWithDb } = await import("../../src/lib/server/db");
const { syncJobs } = await import("../../src/lib/server/db/schema");

export type Tx = ReturnType<typeof createRequestDb>["db"];

export function gate(): { open: () => void; ready: Promise<void> } {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, ready };
}

/** Runs a check on temporary tables that hold one git source with one pending job. */
export async function withJob(
  check: (tx: Tx, source: string, project: string) => Promise<void>,
): Promise<void> {
  const handle = createRequestDb(getVerifiedTestDatabaseUrl);
  try {
    await handle.db.transaction(async (tx) =>
      runWithDb(tx, async () => {
        const source = crypto.randomUUID(),
          project = crypto.randomUUID();
        await tx.execute(
          sql`create temp table sync_jobs(like public.sync_jobs including defaults including indexes) on commit drop`,
        );
        await tx.execute(
          sql`create temp table git_sources(id uuid,project_id uuid,subpath text,last_synced_commit text,last_synced_at timestamptz,sync_status text,sync_error text,next_sync_at timestamptz,failing_since timestamptz,failure_notified_at timestamptz,paused_at timestamptz,updated_at timestamptz) on commit drop`,
        );
        await tx.execute(sql`insert into git_sources(id,project_id) values(${source},${project})`);
        await tx.insert(syncJobs).values({
          gitSourceId: source,
          projectId: project,
          force: true,
          requestedAt: new Date(),
        });
        await check(tx, source, project);
      }),
    );
  } finally {
    await handle.close();
  }
}

export function context(
  source: string,
  project: string,
  sha: string,
  subpath: string | null,
  fetchConfig: () => Promise<void>,
): ModeBase {
  return {
    gitSourceId: source,
    projectId: project,
    subpath,
    orgSlug: "org",
    projectSlug: "proj",
    branch: "main",
    bucket: {},
    forge: {
      fetchTree: () =>
        Promise.resolve({
          ok: true,
          value: {
            sha,
            tree: ["docs/docs.json", "docs/guide.md", "docs/other.md"].map((path) => ({
              type: "blob",
              path,
            })),
          },
        }),
      fetchTags: () => Promise.resolve({ ok: true, value: [] }),
      fetchFile: async () => {
        await fetchConfig();
        return { ok: true, content: "{}" };
      },
    },
  } as unknown as ModeBase;
}
