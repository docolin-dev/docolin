import { expect, setSystemTime, spyOn, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";
import type { ModeBase } from "../../src/lib/sync/run";
import { withJob, type Tx } from "./sync-fixture";

const { docos, gitSources, syncFileErrors, syncJobs, versions } =
  await import("../../src/lib/server/db/schema");
const run = await import("../../src/lib/sync/run");
const { drainSyncJob } = await import("../../src/lib/sync/job");
const { createDiscussion } = await import("../../src/lib/server/discussions");

const bucket = {} as Parameters<typeof drainSyncJob>[1];
const TIMEOUT_MS = 30_000;
const OFFLINE = { ok: false, reason: "network_error", message: "offline" };
const NOT_FOUND = { ok: false, reason: "not_found", message: "404" };

type Files = Record<string, string>;

function page(text: string): string {
  return `---\ntitle: Page\nauthors:\n  - name: Author\ndocolin:\n  schema_version: 1\n  kind: tools/docolin\n  type: how-to\n---\n${text}`;
}

/** A repo whose docs live in `docs/`. Every push replaces all of its files. */
class FakeRepo {
  readonly commits = new Map<string, Files>();
  readonly renames = new Map<string, string>();
  head = "";
  /** Files that can be checked, but not downloaded again to publish them. */
  failing: string[] = [];
  isPublishing = false;
  /** How often the Mintlify config can be downloaded before that fails. */
  configDownloads = Infinity;
  configFailure = OFFLINE;
  tree: "complete" | "incomplete" | "offline" = "complete";
  /** The commits whose file list was requested. */
  treeRequests: string[] = [];

  readonly forge = {
    fetchTags: () => Promise.resolve({ ok: true, value: [] }),
    fetchTree: (ref: string) => {
      this.treeRequests.push(ref);
      if (this.tree === "offline") return Promise.resolve(OFFLINE);
      const sha = ref === "main" ? this.head : ref;
      return Promise.resolve({
        ok: true,
        value: {
          sha,
          truncated: this.tree === "incomplete",
          tree: Object.keys(this.commits.get(sha) ?? {}).map((path) => ({ type: "blob", path })),
        },
      });
    },
    fetchCompare: (base: string) => {
      const before = this.commits.get(base) ?? {};
      const after = this.commits.get(this.head) ?? {};
      const files: { filename: string; status: string; previousFilename?: string }[] = [];
      const moved = new Set<string>();
      for (const [filename, content] of Object.entries(after)) {
        if (before[filename] === content) continue;
        const previousFilename = this.renames.get(filename);
        if (
          previousFilename !== undefined &&
          previousFilename in before &&
          before[previousFilename] !== after[previousFilename]
        ) {
          moved.add(previousFilename);
          files.push({ filename, status: "renamed", previousFilename });
        } else files.push({ filename, status: filename in before ? "modified" : "added" });
      }
      for (const filename of Object.keys(before)) {
        if (!(filename in after) && !moved.has(filename))
          files.push({ filename, status: "removed" });
      }
      return Promise.resolve({
        ok: true,
        value: { files, resolvedSha: this.head, truncated: false },
      });
    },
    fetchFile: (ref: string, path: string) => {
      if (this.isPublishing && this.failing.includes(path)) return Promise.resolve(OFFLINE);
      const files = this.commits.get(ref) ?? {};
      if (!(path in files)) return Promise.resolve(NOT_FOUND);
      if (path.endsWith(".json") && --this.configDownloads < 0) {
        return Promise.resolve(this.configFailure);
      }
      return Promise.resolve({ ok: true, content: files[path] });
    },
  };
}

interface Site {
  repo: FakeRepo;
  /** Pushes files as a new commit, syncs until the job is over, and returns the sync status. */
  push: (sha: string, files: Files) => Promise<string | null>;
  /** The text of every page, or "deleted". */
  pages: () => Promise<Files>;
  /** The commits a page was published from. */
  history: (path: string) => Promise<(string | null)[]>;
  errors: () => Promise<string[]>;
}

async function withSite(files: Files, check: (site: Site, tx: Tx) => Promise<void>): Promise<void> {
  await withJob(async (tx, source, project) => {
    for (const table of ["docos", "versions", "sync_file_errors"]) {
      await tx.execute(
        sql.raw(`create temp table ${table}(like public.${table} including all) on commit drop`),
      );
    }
    await tx.delete(syncJobs);
    // A second project with leftovers of its own, which these syncs must not touch.
    const neighbor = crypto.randomUUID();
    await tx.execute(
      sql`insert into git_sources(id,project_id,last_synced_at) values(${neighbor},${neighbor},'2020-01-01')`,
    );
    for (const pathInSource of ["docs/moved-later.md", "docs/moved.md"]) {
      await tx.insert(docos).values({ projectId: neighbor, gitSourceId: neighbor, pathInSource });
    }

    const repo = new FakeRepo();
    const load = spyOn(run, "loadSyncContext").mockImplementation(async () => {
      const [{ commit }] = await tx
        .select({ commit: gitSources.lastSyncedCommit })
        .from(gitSources)
        .where(eq(gitSources.id, source));
      return {
        ctx: {
          bucket,
          forge: repo.forge,
          repoUrl: "https://github.com/org/proj",
          projectId: project,
          projectSlug: "proj",
          orgSlug: "org",
          gitSourceId: source,
          branch: "main",
          subpath: "docs",
        } as unknown as ModeBase,
        lastSyncedCommit: commit,
      };
    });
    const site: Site = {
      repo,
      push: async (sha, pushed) => {
        repo.commits.set(sha, pushed);
        repo.head = sha;
        await tx
          .insert(syncJobs)
          .values({ gitSourceId: source, projectId: project, requestedAt: new Date() });
        for (let step = 0; step < 30; step++) {
          const [job] = await tx.select().from(syncJobs);
          repo.isPublishing = job.phase === "processing";
          const { more } = await drainSyncJob(source, bucket, []);
          if (!more) break;
        }
        const [state] = await tx
          .select({ status: gitSources.syncStatus })
          .from(gitSources)
          .where(eq(gitSources.id, source));
        return state.status;
      },
      pages: async () => {
        const rows = await tx
          .select({ path: docos.pathInSource, deletedAt: docos.deletedAt, text: versions.bodyText })
          .from(docos)
          .innerJoin(versions, eq(versions.id, docos.latestPublishedVersionId))
          .where(eq(docos.gitSourceId, source));
        const texts: Files = {};
        for (const { path, deletedAt, text } of rows) {
          if (path !== null) texts[path] = deletedAt === null ? text.trim() : "deleted";
        }
        return texts;
      },
      history: async (path) => {
        const rows = await tx
          .select({ commit: versions.commitSha })
          .from(versions)
          .innerJoin(docos, eq(docos.id, versions.docoId))
          .where(and(eq(docos.gitSourceId, source), eq(docos.pathInSource, path)))
          .orderBy(asc(versions.versionNumber));
        return rows.map((row) => row.commit);
      },
      errors: async () =>
        (await tx.select({ path: syncFileErrors.filePath }).from(syncFileErrors)).map(
          (row) => row.path,
        ),
    };
    try {
      expect(await site.push("base", files)).toBe("idle");
      repo.treeRequests = [];
      await check(site, tx);
    } finally {
      load.mockRestore();
    }
  });
}

test(
  "a broken new file that gets deleted again doesn't block later syncs",
  async () => {
    await withSite({ "docs/guide.md": page("one") }, async ({ repo, push, pages, errors }) => {
      expect(
        await push("A", { "docs/guide.md": page("one"), "docs/new.md": "no frontmatter" }),
      ).toBe("error");
      expect(await errors()).toEqual(["docs/new.md"]);

      expect(await push("B", { "docs/guide.md": page("two") })).toBe("idle");
      expect(await pages()).toEqual({ "docs/guide.md": "two" });
      expect(await errors()).toEqual([]);
      expect(repo.treeRequests).toEqual(["B"]);

      // With nothing left over, a sync doesn't need the file list.
      repo.treeRequests = [];
      expect(await push("C", { "docs/guide.md": page("three") })).toBe("idle");
      expect(repo.treeRequests).toEqual([]);
    });
  },
  TIMEOUT_MS,
);

test(
  "a file with an error stays an error while it is still in the repo",
  async () => {
    const broken = { "docs/new.md": "no frontmatter" };
    await withSite({ "docs/guide.md": page("one") }, async ({ push, pages, errors }) => {
      await push("A", { "docs/guide.md": page("one"), ...broken });
      expect(await push("B", { "docs/guide.md": page("two"), ...broken })).toBe("error");
      expect(await errors()).toEqual(["docs/new.md"]);
      expect(await pages()).toEqual({ "docs/guide.md": "one" });
    });
  },
  TIMEOUT_MS,
);

test(
  "undoing a broken change checks the file again and clears its error",
  async () => {
    const before = { "docs/guide.md": page("one") };
    await withSite(before, async ({ push, pages, history, errors }) => {
      expect(await push("A", { "docs/guide.md": "no frontmatter" })).toBe("error");
      expect(await push("B", before)).toBe("idle");
      expect(await errors()).toEqual([]);
      expect(await pages()).toEqual({ "docs/guide.md": "one" });
      expect(await history("docs/guide.md")).toEqual(["base", "B"]);
    });
  },
  TIMEOUT_MS,
);

test(
  "the next push repairs what a half-finished sync already changed",
  async () => {
    const before = {
      "docs/guide.md": page("one"),
      "docs/moved-later.md": page("same"),
      "docs/setup/README.md": page("setup"),
      "elsewhere.md": page("not in the docs folder"),
    };
    const after = {
      "docs/added.md": page("added"),
      "docs/guide.md": page("two"),
      "docs/moved.md": page("same"),
      "docs/setup/README.md": "Only for the repo",
      "docs/z.md": page("z"),
      "elsewhere.md": page("not in the docs folder"),
    };
    await withSite(before, async ({ repo, push, pages, errors }) => {
      repo.renames.set("docs/moved.md", "docs/moved-later.md");
      repo.failing = ["docs/z.md"];
      expect(await push("A", after)).toBe("error");
      expect(await pages()).toEqual({
        "docs/added.md": "added",
        "docs/guide.md": "two",
        "docs/moved.md": "same",
        "docs/setup/README.md": "deleted",
      });

      // Everything goes back to how it was, so there is nothing to compare.
      expect(await push("B", before)).toBe("idle");
      expect(await pages()).toEqual({
        "docs/added.md": "deleted",
        "docs/guide.md": "one",
        "docs/moved.md": "deleted",
        "docs/moved-later.md": "same",
        "docs/setup/README.md": "setup",
      });
      expect(await errors()).toEqual([]);

      // The same change again, now without the failing download.
      repo.failing = [];
      expect(await push("C", after)).toBe("idle");
      expect(await pages()).toEqual({
        "docs/added.md": "added",
        "docs/guide.md": "two",
        "docs/moved.md": "same",
        "docs/moved-later.md": "deleted",
        "docs/setup/README.md": "deleted",
        "docs/z.md": "z",
      });
    });
  },
  TIMEOUT_MS,
);

test(
  "a file that was renamed and comes back next to its copy gets published again",
  async () => {
    await withSite({ "docs/a.md": page("same") }, async ({ repo, push, pages }) => {
      repo.renames.set("docs/b.md", "docs/a.md");
      repo.failing = ["docs/z.md"];
      expect(await push("A", { "docs/b.md": page("same"), "docs/z.md": page("z") })).toBe("error");
      expect(await pages()).toEqual({ "docs/b.md": "same" });

      expect(await push("B", { "docs/a.md": page("same"), "docs/b.md": page("same") })).toBe(
        "idle",
      );
      expect(await pages()).toEqual({ "docs/a.md": "same", "docs/b.md": "same" });
    });
  },
  TIMEOUT_MS,
);

test(
  "a rename is undone even if the sync failed before it published anything",
  async () => {
    const before = { "docs/a.md": page("same") };
    await withSite(before, async ({ repo, push, pages }) => {
      repo.renames.set("docs/b.md", "docs/a.md");
      expect(await push("A", { "docs/b.md": page("same"), "docs/z.md": "no frontmatter" })).toBe(
        "error",
      );
      expect(await pages()).toEqual({ "docs/b.md": "same" });

      expect(await push("B", before)).toBe("idle");
      expect(await pages()).toEqual({ "docs/a.md": "same", "docs/b.md": "deleted" });
    });
  },
  TIMEOUT_MS,
);

test(
  "deleting a broken file that never was a page clears its error",
  async () => {
    const guide = { "docs/guide.md": page("one") };
    const readme = "docs/setup/README.md";
    await withSite({ ...guide, [readme]: "Only for the repo" }, async ({ push, errors }) => {
      const broken = "---\ntitle: Page\ndocolin:\n  schema_version: 1\n---\nText";
      expect(await push("A", { ...guide, [readme]: broken })).toBe("error");
      expect(await errors()).toEqual([readme]);
      expect(await push("B", guide)).toBe("idle");
      expect(await errors()).toEqual([]);
    });
  },
  TIMEOUT_MS,
);

test(
  "a repair leaves pages alone that were deleted before",
  async () => {
    const readme = "docs/setup/README.md";
    const before = { "docs/guide.md": page("one"), [readme]: page("setup") };
    const optedOut = { "docs/guide.md": page("one"), [readme]: "Only for the repo" };
    await withSite(before, async ({ repo, push, pages }, tx) => {
      const deletedAt = async (): Promise<Date | null> => {
        const [row] = await tx
          .select({ deletedAt: docos.deletedAt })
          .from(docos)
          .where(eq(docos.pathInSource, readme));
        return row.deletedAt;
      };
      expect(await push("A", optedOut)).toBe("idle");
      const deleted = await deletedAt();
      expect(deleted).not.toBeNull();

      repo.failing = ["docs/z.md"];
      await push("B", { ...optedOut, "docs/guide.md": page("two"), "docs/z.md": page("z") });
      expect(await push("C", optedOut)).toBe("idle");
      expect(await pages()).toEqual({ "docs/guide.md": "one", [readme]: "deleted" });
      expect(await deletedAt()).toEqual(deleted);
    });
  },
  TIMEOUT_MS,
);

test(
  "a page can be renamed to the path of a deleted one",
  async () => {
    const before = { "docs/a.md": page("a"), "docs/b.md": page("b") };
    await withSite(before, async ({ repo, push, pages, history }) => {
      expect(await push("A", { "docs/a.md": page("a") })).toBe("idle");
      repo.renames.set("docs/b.md", "docs/a.md");
      expect(await push("B", { "docs/b.md": page("a") })).toBe("idle");
      expect(await pages()).toEqual({ "docs/a.md": "deleted", "docs/b.md": "a" });
      expect(await history("docs/b.md")).toEqual(["base", "B"]);
      expect(await history("docs/a.md")).toEqual(["base"]);
    });
  },
  TIMEOUT_MS,
);

test(
  "two pages that swap their paths both stay online",
  async () => {
    const before = { "docs/a.md": page("a"), "docs/b.md": page("b") };
    await withSite(before, async ({ repo, push, pages }) => {
      repo.renames.set("docs/a.md", "docs/b.md").set("docs/b.md", "docs/a.md");
      expect(await push("A", { "docs/a.md": page("b"), "docs/b.md": page("a") })).toBe("idle");
      expect(await pages()).toEqual({ "docs/a.md": "b", "docs/b.md": "a" });
    });
  },
  TIMEOUT_MS,
);

test(
  "a page stays online if it takes the path of one that leaves the docs folder",
  async () => {
    const before = { "docs/a.md": page("a"), "docs/b.md": page("b") };
    await withSite(before, async ({ repo, push, pages }) => {
      repo.renames.set("archive/b.md", "docs/b.md").set("docs/b.md", "docs/a.md");
      expect(await push("A", { "archive/b.md": page("b"), "docs/b.md": page("a") })).toBe("idle");
      expect(await pages()).toEqual({ "docs/a.md": "deleted", "docs/b.md": "a" });
    });
  },
  TIMEOUT_MS,
);

// The config is downloaded once to find it and once to read it.
for (const { configDownloads, configFailure } of [
  { configDownloads: 0, configFailure: OFFLINE },
  { configDownloads: 1, configFailure: OFFLINE },
  { configDownloads: 1, configFailure: NOT_FOUND },
]) {
  test(
    `a Mintlify config that fails to download fails the sync (${configFailure.message} after ${String(configDownloads)} downloads)`,
    async () => {
      const config = { "docs/docs.json": "{}" };
      const before = { ...config, "docs/a.mdx": page("one"), "docs/b.md": page("one") };
      const after = { ...config, "docs/a.mdx": page("two"), "docs/b.md": page("two") };
      await withSite(before, async ({ repo, push, pages }, tx) => {
        repo.configDownloads = configDownloads;
        repo.configFailure = configFailure;
        expect(await push("A", after)).toBe("error");
        expect(await pages()).toEqual({ "docs/a.mdx": "one", "docs/b.md": "one" });
        const errors = await tx.select({ message: gitSources.syncError }).from(gitSources);
        expect(errors).toContainEqual({
          message: `Could not fetch docs/docs.json from the source repo: ${configFailure.message}`,
        });

        repo.configDownloads = Infinity;
        expect(await push("B", after)).toBe("idle");
        expect(await pages()).toEqual({ "docs/a.mdx": "two", "docs/b.md": "two" });
      });
    },
    TIMEOUT_MS,
  );
}

test(
  "leftovers are found even if the servers' clocks are wrong",
  async () => {
    const before = { "docs/guide.md": page("one") };
    const after = { "docs/guide.md": page("two"), "docs/z.md": page("z") };
    await withSite(before, async ({ repo, push, pages }) => {
      try {
        // A server with a fast clock finishes a sync.
        setSystemTime(new Date(Date.now() + 60_000));
        expect(await push("A", before)).toBe("idle");
        setSystemTime();
        repo.failing = ["docs/z.md"];
        expect(await push("B", after)).toBe("error");
        expect(await push("C", before)).toBe("idle");
        expect(await pages()).toEqual({ "docs/guide.md": "one" });

        // A server with a slow clock publishes the pages of a sync that fails.
        setSystemTime(new Date(Date.now() - 60_000));
        expect(await push("D", after)).toBe("error");
        setSystemTime();
        expect(await push("E", before)).toBe("idle");
        expect(await pages()).toEqual({ "docs/guide.md": "one" });
      } finally {
        setSystemTime();
      }
    });
  },
  TIMEOUT_MS,
);

test(
  "a new discussion doesn't make the next sync publish its page again",
  async () => {
    const files = { "docs/guide.md": page("one") };
    await withSite(files, async ({ repo, push, history }, tx) => {
      await tx.execute(
        sql`create temp table discussions(like public.discussions including all) on commit drop`,
      );
      const [{ id }] = await tx
        .select({ id: docos.id })
        .from(docos)
        .where(eq(docos.pathInSource, "docs/guide.md"));
      const { number } = await createDiscussion({
        docoId: id,
        title: "Question",
        bodyText: "Text",
        userId: crypto.randomUUID(),
      });
      expect(number).toBe(1);

      expect(await push("A", files)).toBe("idle");
      expect(await history("docs/guide.md")).toEqual(["base"]);
      expect(repo.treeRequests).toEqual([]);
    });
  },
  TIMEOUT_MS,
);

test(
  "nothing gets deleted without a complete file list",
  async () => {
    const before = { "docs/guide.md": page("one") };
    await withSite(before, async ({ repo, push, pages, errors }) => {
      repo.failing = ["docs/z.md"];
      await push("A", {
        "docs/added.md": page("added"),
        "docs/guide.md": page("two"),
        "docs/z.md": page("z"),
      });
      const halfFinished = { "docs/added.md": "added", "docs/guide.md": "two" };
      expect(await pages()).toEqual(halfFinished);

      repo.tree = "offline";
      expect(await push("B", before)).toBe("error");
      expect(await pages()).toEqual(halfFinished);

      // The file with the error isn't in the list, but it could still be in the repo.
      repo.tree = "incomplete";
      expect(await push("C", before)).toBe("error");
      expect(await errors()).toEqual(["docs/z.md"]);
      expect(await pages()).toEqual(halfFinished);

      // Files that are in the list get repaired anyway.
      repo.failing = [];
      expect(await push("D", { ...before, "docs/z.md": page("z") })).toBe("idle");
      expect(await pages()).toEqual({
        "docs/added.md": "added",
        "docs/guide.md": "one",
        "docs/z.md": "z",
      });
    });
  },
  TIMEOUT_MS,
);
