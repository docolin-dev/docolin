import { and, eq, gt } from "drizzle-orm";
import { db } from "$lib/server/db";
import { docos, gitSources } from "$lib/server/db/schema";
import type { Forge } from "$lib/git/forge";
import type { GitHubResult } from "$lib/git/github-api";

// An incremental sync only compares with the last finished one. A sync that failed
// can leave two things behind that this comparison may not show: files with an error,
// and docos it already changed. This looks both up in the repo's file list.

/** What to do with the files an unfinished sync left behind. */
export interface Leftovers {
  toProcess: string[];
  toDelete: string[];
  /** Files that had an error and are gone from the repo. */
  resolvedErrors: string[];
}

export interface LeftoverQuery {
  forge: Forge;
  gitSourceId: string;
  /** The commit this sync goes to. */
  targetSha: string;
  /** Files with an error that the comparison doesn't list. */
  erroredPaths: string[];
  isDoco: (path: string) => boolean;
}

/** Finds the leftovers. Loads the repo's file list, but only if there can be any. The
 *  result can include files that the comparison lists too. */
export async function findLeftovers(query: LeftoverQuery): Promise<GitHubResult<Leftovers>> {
  const { forge, gitSourceId, targetSha, erroredPaths, isDoco } = query;
  const changedPaths = await pathsChangedSinceLastSync(gitSourceId);
  if (erroredPaths.length === 0 && changedPaths.length === 0) {
    return { ok: true, value: { toProcess: [], toDelete: [], resolvedErrors: [] } };
  }

  const tree = await forge.fetchTree(targetSha);
  if (!tree.ok) return tree;
  const files = new Set(
    tree.value.tree.filter((entry) => entry.type === "blob").map((entry) => entry.path),
  );
  // A file missing from an incomplete list may still exist.
  const isGone = (path: string): boolean => !tree.value.truncated && !files.has(path);

  const toProcess = new Set(erroredPaths.filter((path) => !isGone(path)));
  if (changedPaths.length > 0) {
    const changed = new Set(changedPaths);
    // A file can be left without a doco: a rename moved it away, and the old file came
    // back.
    const known = await knownPaths(gitSourceId);
    for (const path of files) {
      if (isDoco(path) && (changed.has(path) || !known.has(path))) toProcess.add(path);
    }
  }
  return {
    ok: true,
    value: {
      toProcess: [...toProcess],
      toDelete: changedPaths.filter(isGone),
      resolvedErrors: erroredPaths.filter(isGone),
    },
  };
}

async function pathsChangedSinceLastSync(gitSourceId: string): Promise<string[]> {
  const rows = await db
    .select({ path: docos.pathInSource })
    .from(docos)
    .innerJoin(gitSources, eq(gitSources.id, docos.gitSourceId))
    .where(and(eq(docos.gitSourceId, gitSourceId), gt(docos.updatedAt, gitSources.lastSyncedAt)));
  return rows.flatMap((row) => row.path ?? []);
}

/** The paths of all docos, deleted ones too. */
async function knownPaths(gitSourceId: string): Promise<Set<string>> {
  const rows = await db
    .select({ path: docos.pathInSource })
    .from(docos)
    .where(eq(docos.gitSourceId, gitSourceId));
  return new Set(rows.flatMap((row) => row.path ?? []));
}
