import { test, expect, mock, spyOn } from "bun:test";
import type { ModeBase } from "./run";
import { SITE_URL } from "$lib/site";
void mock.module("$env/dynamic/private", () => ({ env: {} }));
const { runWithDb } = await import("$lib/server/db");
const { buildPlan, validatePlanBatch, planErrorCount, processPlanBatch } = await import("./run");
const purge = await import("./cache-purge");

for (const failure of ["validation", "processing"]) {
  test("renamed doco purges both paths despite failed " + failure, async () => {
    const from = "docs/old.md",
      to = "docs/guide.html.md";
    const files = [{ filename: to, previousFilename: from, status: "renamed" }];
    if (failure === "validation")
      files.push({ filename: "docs/broken.md", previousFilename: "", status: "modified" });
    let reads = 0;
    const ctx = {
      orgSlug: "org",
      projectSlug: "proj",
      subpath: "docs",
      projectId: "p",
      gitSourceId: "s",
      branch: "main",
      forge: {
        fetchCompare: () =>
          Promise.resolve({ ok: true, value: { files, resolvedSha: "new", truncated: false } }),
        fetchTags: () => Promise.resolve({ ok: true, value: [] }),
        fetchFile: (_ref: string, path: string) => {
          if (path === "docs/docs.json") return Promise.resolve({ ok: true, content: "{}" });
          if (path === to && ++reads === 1)
            return Promise.resolve({
              ok: true,
              content:
                "---\ntitle: Guide\nauthors:\n  - name: Author\ndocolin:\n  schema_version: 1\n  kind: hardware/gpu/nvidia/driver-install\n  type: how-to\n---\nText",
            });
          if (path === "docs/broken.md") return Promise.resolve({ ok: true, content: "invalid" });
          return Promise.resolve({ ok: false, message: "offline", reason: "network_error" });
        },
      },
    } as unknown as ModeBase;
    const errors: string[] = [];
    let moved = false;
    const db = {
      select: () => ({
        from: () => ({
          where: () => errors.map((filePath) => ({ filePath })),
          innerJoin: () => ({ where: () => [] }),
        }),
      }),
      update: () => ({
        set: (values: { pathInSource?: string }) => ({
          where: () => ({
            returning: () => {
              moved = values.pathInSource === to;
              return [{ id: "b" }];
            },
          }),
        }),
      }),
      delete: () => ({ where: () => undefined }),
      insert: () => ({
        values: (values: { filePath: string }) => ({
          onConflictDoUpdate: () => errors.push(values.filePath),
        }),
      }),
    } as unknown as Parameters<typeof runWithDb>[0];
    const flush = spyOn(purge, "purgeCacheUrls").mockResolvedValue(true);
    try {
      await runWithDb(db, async () => {
        const result = await buildPlan(ctx, "base", false);
        if (result.kind !== "plan") throw Error("Expected incremental plan");
        const { plan } = result;
        expect(moved).toBe(true);
        await validatePlanBatch(ctx, plan, plan.pending);
        if (failure === "validation") {
          expect(await planErrorCount(ctx.projectId, plan.pending)).toBe(1);
          expect(errors).toEqual(["docs/broken.md"]);
        } else {
          expect(errors).toHaveLength(0);
          const batch = await processPlanBatch(ctx, plan, plan.pending).catch(() => "failed");
          expect(batch).toBe("failed");
          expect(errors).toEqual([to]);
        }
      });
      const urls = flush.mock.calls.flatMap(([keys]) => keys);
      for (const locale of ["", "/de", "/fr"])
        for (const stem of ["old", "guide.html"]) {
          const html = SITE_URL + locale + "/stats/org/proj/" + stem;
          expect(urls).toContain(html);
          expect(urls).toContain(
            html + (stem === "old" ? "/" : "") + "__data.json?x-sveltekit-invalidated=01",
          );
        }
    } finally {
      flush.mockRestore();
    }
  });
}

test("a large rename purge cannot spend the release tag lookup budget", async () => {
  const files = Array.from({ length: 60 }, (_, i) => ({
    filename: "new/" + String(i) + ".md",
    previousFilename: "old/" + String(i) + ".md",
    status: "renamed",
  }));
  let remaining = 50;
  const ctx = {
    orgSlug: "org",
    projectSlug: "proj",
    subpath: null,
    projectId: "p",
    gitSourceId: "s",
    branch: "main",
    forge: {
      fetchCompare: () =>
        Promise.resolve({ ok: true, value: { files, resolvedSha: "head", truncated: false } }),
      fetchFile: () => Promise.resolve({ ok: false, reason: "not_found" }),
      fetchTags: () =>
        Promise.resolve(
          --remaining >= 0
            ? { ok: true, value: [{ name: "v1", commitSha: "head" }] }
            : { ok: false, reason: "network_error" },
        ),
    },
  } as unknown as ModeBase;
  const db = {
    select: () => ({
      from: () => ({ where: () => [], innerJoin: () => ({ where: () => [] }) }),
    }),
    update: () => ({ set: () => ({ where: () => ({ returning: () => [{ id: "b" }] }) }) }),
  } as unknown as Parameters<typeof runWithDb>[0];
  const flush = spyOn(purge, "purgeCacheUrls").mockImplementation((urls) => {
    remaining -= Math.ceil(new Set(urls).size / 30);
    return Promise.resolve(remaining >= 0);
  });
  try {
    const result = await runWithDb(db, () => buildPlan(ctx, "base", false));
    if (result.kind !== "plan") throw Error("Expected incremental plan");
    expect(result.plan.renamedCount).toBe(60);
    expect(remaining).toBeLessThan(0);
    expect(result.plan.versionTag).toBe("v1");
  } finally {
    flush.mockRestore();
  }
});
