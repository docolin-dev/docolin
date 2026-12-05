import { eq } from "drizzle-orm";
import { dev, version as BUILD_VERSION } from "$app/environment";
import { db } from "$lib/server/db";
import { meta } from "$lib/server/db/schema";
import { RENDERER_VERSION } from "$lib/markdown/render";
import { purgeCacheEverything } from "$lib/sync/cache-purge";

// Makes every deploy (new SvelteKit build version) or RENDERER_VERSION bump
// automatically invalidate the edge cache on Cloudflare Workers. Both rendered
// doco HTML and SvelteKit `__data.json` payloads are edge-cached, and Workers
// deploys do not auto-purge the zone cache, so tracking the build version
// prevents client/server payload skew after a deploy.
//
// Called from the sync cron tick (the most frequent scheduled entry point):
// one indexed read per tick, and after a deploy with a new version, one
// purge-everything. Purge first, record after, so a failed purge retries on
// the next tick instead of being lost. Skipped in local `vite dev`, where
// SvelteKit regenerates `version` on every server restart.

const META_KEY = "renderer_version";

export function currentCacheVersion(
  rendererVersion: string = RENDERER_VERSION,
  buildVersion: string = BUILD_VERSION,
): string {
  return `${rendererVersion}:${buildVersion}`;
}

export interface RendererPurgeOptions {
  targetVersion?: string;
  isDev?: boolean;
}

/** Purges the whole zone cache once after a deploy changed RENDERER_VERSION or
 *  the SvelteKit build version. No-op in local dev and a single SELECT on
 *  steady-state production ticks. */
export async function purgeOnRendererChange(options?: RendererPurgeOptions): Promise<void> {
  if (options?.isDev ?? dev) return;
  const targetVersion = options?.targetVersion ?? currentCacheVersion();

  const rows = await db.select({ value: meta.value }).from(meta).where(eq(meta.key, META_KEY));
  const stored = rows.length > 0 ? rows[0].value : null;
  if (stored === targetVersion) return;

  const purged = await purgeCacheEverything();
  if (!purged) return;

  await db
    .insert(meta)
    .values({ key: META_KEY, value: targetVersion, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: meta.key,
      set: { value: targetVersion, updatedAt: new Date() },
    });
  console.log(
    `Cache version changed (${stored ?? "unset"} -> ${targetVersion}); purged the zone cache.`,
  );
}
