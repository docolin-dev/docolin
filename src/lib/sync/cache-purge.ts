import { env } from "$lib/server/env";

// Cloudflare cache purge for doco latest URLs. After a sync publishes new
// versions, we tell CF to drop the cached HTML for every affected URL so the
// next reader hits a fresh function invocation. Versioned URLs (`...@{sha}`)
// are immutable and never purged.
//
// Setup: a CF API token scoped to `Zone.Cache Purge` on the zone serving
// docolin.com. Token + zone id come from env; both unset means we no-op with
// a warning so local dev / tests don't fail because of CF config.
//
// API: POST https://api.cloudflare.com/client/v4/zones/{zone}/purge_cache
// with `{ files: [...] }`. Max 30 URLs per call, so chunk if needed. Failures
// are logged but don't throw: a missed purge degrades to "edge serves stale
// for up to s-maxage", which the doco viewer's stale-while-revalidate window
// recovers from; throwing here would crash the sync handler after the DB has
// already committed.

// CF API caps each purge_cache call at 30 URLs.
const PURGE_CHUNK_SIZE = 30;

async function checkCloudflarePurgeResponse(res: Response, label: string): Promise<boolean> {
  const body = await res.text();
  if (!res.ok) {
    console.error(`${label} failed (status ${res.status.toString()}): ${body.slice(0, 500)}`);
    return false;
  }
  // Cloudflare returns JSON `{ success: boolean, errors: [...] }`; require valid
  // JSON with `success: true` so empty bodies, proxy interstitials, or partial
  // failures never look like a completed purge.
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    console.error(`${label} returned invalid JSON: ${body.slice(0, 500)}`);
    return false;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("success" in parsed) ||
    parsed.success !== true
  ) {
    console.error(`${label} rejected by Cloudflare: ${body.slice(0, 500)}`);
    return false;
  }
  return true;
}

/** Purges the entire zone cache. Reserved for rare global invalidations (a
 *  renderer version change re-renders every doco, so per-URL purging would
 *  mean enumerating the whole site). Returns whether the purge succeeded so
 *  the caller can retry later; same no-op-without-config behavior as above. */
export async function purgeCacheEverything(): Promise<boolean> {
  const zoneId = env.CLOUDFLARE_ZONE_ID;
  const purgeToken = env.CLOUDFLARE_CACHE_PURGE_TOKEN;
  if (!zoneId || !purgeToken) {
    console.warn(
      "Cache purge-everything skipped: CLOUDFLARE_ZONE_ID / CLOUDFLARE_CACHE_PURGE_TOKEN unset.",
    );
    // Stay pending: a misconfigured production must keep retrying (and
    // logging) until the secrets exist, not silently mark the purge done.
    // Local dev doesn't run the cron, so the retry costs nothing there.
    return false;
  }
  // try-catch: fetch to an external API can always fail at the network layer;
  // the caller retries on the next cron tick.
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${purgeToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ purge_everything: true }),
    });
    return await checkCloudflarePurgeResponse(res, "Cache purge-everything");
  } catch (err) {
    console.error("Cache purge-everything request threw", err);
    return false;
  }
}

export async function purgeCacheUrls(urls: string[]): Promise<boolean> {
  const uniqueUrls = [...new Set(urls)];
  if (uniqueUrls.length === 0) return true;

  const zoneId = env.CLOUDFLARE_ZONE_ID;
  const purgeToken = env.CLOUDFLARE_CACHE_PURGE_TOKEN;
  if (!zoneId || !purgeToken) {
    console.warn(
      `Cache purge skipped: CLOUDFLARE_ZONE_ID / CLOUDFLARE_CACHE_PURGE_TOKEN unset. ${uniqueUrls.length.toString()} URL(s) would have been purged.`,
    );
    return false;
  }

  let verified = true;
  for (let i = 0; i < uniqueUrls.length; i += PURGE_CHUNK_SIZE) {
    const chunk = uniqueUrls.slice(i, i + PURGE_CHUNK_SIZE);
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`, {
        method: "POST",
        // Let checkCloudflarePurgeResponse reject redirects without following them.
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
        headers: {
          authorization: `Bearer ${purgeToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ files: chunk }),
      });
      if (!(await checkCloudflarePurgeResponse(res, "Cache purge"))) verified = false;
    } catch (err) {
      verified = false;
      console.error("Cache purge request threw", err);
    }
  }
  return verified;
}

import { sql } from "drizzle-orm";
import { locales, baseLocale } from "$paraglide/runtime";
import { SITE_URL } from "$lib/site";
import {
  dataPathname,
  encodeDocoUrlPath,
  normalizeSubpath,
  pathFromSourcePath,
} from "$lib/doco-urls";
import type { db } from "$lib/server/db";

interface SubjectRow extends Record<string, unknown> {
  org: string;
  project: string;
  project_id: string;
  doco_id: string | null;
  path: string | null;
  subpath: string | null;
}
function addStatsUrls(urls: Set<string>, api: string | null, html: string | null): void {
  for (const locale of locales) {
    const prefix = SITE_URL + (locale === baseLocale ? "" : "/" + locale);
    if (api) urls.add(prefix + api);
    if (html) {
      urls.add(prefix + html);
      urls.add(prefix + dataPathname(html) + "?x-sveltekit-invalidated=01");
    }
  }
}

// A root change can transfer a public stats URL between two published docos,
// including tombstones that a subsequent sync will never visit. Serialize
// with the source update and invalidate both sets of paths after commit.
// The API cache is keyed by ID, so the root has no effect on it.
export async function captureRootStatsUrls(
  tx: Pick<typeof db, "execute">,
  projectId: string,
  nextRoot: string | null,
): Promise<string[]> {
  const { rows: sources } = await tx.execute<{
    id: string;
    subpath: string | null;
    org: string;
    project: string;
  }>(sql`
    select g.id,g.subpath,o.slug as org,p.slug as project from git_sources g
    join projects p on p.id=g.project_id join orgs o on o.id=p.owner_org_id
    where g.project_id=${projectId} for update of g`);
  const source = sources.at(0);
  if (!source) return [];
  const before = normalizeSubpath(source.subpath),
    after = normalizeSubpath(nextRoot);
  if (before === after) return [];
  const { rows } = await tx.execute<{ path: string }>(sql`select path_in_source as path from docos
    where git_source_id=${source.id} and path_in_source is not null and latest_published_version_id is not null`);
  const prefix = "/stats/" + source.org + "/" + source.project + "/";
  const urls = new Set<string>();
  for (const { path } of rows) {
    for (const root of [before, after]) {
      if (root && !path.startsWith(root + "/")) continue;
      addStatsUrls(urls, null, prefix + encodeDocoUrlPath(pathFromSourcePath(path, root)));
    }
  }
  return [...urls];
}

export function statsUrls(rows: SubjectRow[], includeProject: boolean): string[] {
  const urls = new Set<string>();
  for (const row of rows) {
    const root = "/stats/" + row.org + "/" + row.project;
    if (includeProject) addStatsUrls(urls, "/api/stats/project/" + row.project_id, root);
    if (row.doco_id)
      addStatsUrls(
        urls,
        "/api/stats/doco/" + row.doco_id,
        row.path ? root + "/" + encodeDocoUrlPath(pathFromSourcePath(row.path, row.subpath)) : null,
      );
  }
  return [...urls];
}
// Read coordinates inside the deleting transaction, before a cascade or detach.
// Only send the collected purge after that transaction commits.
export async function captureStatsUrls(
  tx: Pick<typeof db, "execute">,
  subject: { projectId: string } | { docoId: string },
): Promise<string[]> {
  const project = "projectId" in subject;
  const { rows } =
    await tx.execute<SubjectRow>(sql`select o.slug as org,p.slug as project,p.id project_id,d.id doco_id,d.path_in_source path,g.subpath
 from projects p join orgs o on o.id=p.owner_org_id left join docos d on d.project_id=p.id
 left join git_sources g on g.id=d.git_source_id
 where ${project ? sql`p.id=${subject.projectId}` : sql`d.id=${subject.docoId}`}`);
  return statsUrls(rows, project);
}
