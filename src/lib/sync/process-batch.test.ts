import { test, expect, mock } from "bun:test";
import type { ModeBase, SyncPlan } from "./run";
import { SITE_URL } from "$lib/site";
void mock.module("$env/dynamic/private", () => ({ env: {} }));
const { runWithDb } = await import("$lib/server/db");
const { processPlanBatch } = await import("./run");

test("changed pages leave the cache with their batch, even if it fails afterwards", async () => {
  const deferredPurges: string[][] = [];
  const ctx = {
    deferredPurges,
    orgSlug: "org",
    projectSlug: "proj",
    subpath: "docs",
    projectId: "p",
    gitSourceId: "s",
    forge: {
      // The READMEs lost their docolin block, so their docos get marked as deleted.
      fetchFile: (_ref: string, path: string) =>
        Promise.resolve(
          path.endsWith("README.md")
            ? { ok: true, content: "Only for the repo" }
            : { ok: false, reason: "network_error", message: "offline" },
        ),
    },
  } as unknown as ModeBase;
  const plan = { targetSha: "new", versionTag: null, mintlify: null } as unknown as SyncPlan;
  let canClearErrors = true;
  const db = {
    update: () => ({ set: () => ({ where: () => ({ returning: () => [{ id: "readme" }] }) }) }),
    delete: () => ({
      where: () => (canClearErrors ? undefined : Promise.reject(Error("database down"))),
    }),
    insert: () => ({ values: () => ({ onConflictDoUpdate: () => undefined }) }),
  } as unknown as Parameters<typeof runWithDb>[0];

  const isPurged = (page: string): boolean =>
    deferredPurges.flat().some((url) => url.startsWith(`${SITE_URL}/org/proj/${page}`));

  await runWithDb(db, async () => {
    await processPlanBatch(ctx, plan, ["docs/start/README.md"]);
    expect(isPurged("start")).toBe(true);

    const failing = processPlanBatch(ctx, plan, ["docs/setup/README.md", "docs/guide.md"]);
    expect(await failing.catch(() => "failed")).toBe("failed");
    expect(isPurged("setup")).toBe(true);
    expect(isPurged("guide")).toBe(false);

    // The page has already changed when its old file error gets cleared.
    canClearErrors = false;
    const halfSaved = processPlanBatch(ctx, plan, ["docs/tools/README.md"]);
    expect(await halfSaved.catch(() => "failed")).toBe("failed");
    expect(isPurged("tools")).toBe(true);
  });
});
