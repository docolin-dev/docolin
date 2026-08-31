import { env } from "$lib/server/env";
import { cachePurgeTargets } from "./cache-purge-targets";

// Cloudflare cache purge, called by the sync engine, the discussion routes and the analytics
// export. Versioned URLs (`...@{sha}`) are immutable and never purged.
//
// Unset credentials no-op with a warning rather than throwing, and a failed purge is logged
// rather than thrown: callers commit to the database first, and a missed purge degrades to the
// edge serving stale until `s-maxage`.

// CF API caps each purge_cache call at 30 URLs.
const PURGE_CHUNK_SIZE = 30;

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
    if (!res.ok) {
      const body = await res.text();
      console.error(
        `Cache purge-everything failed (status ${res.status.toString()}): ${body.slice(0, 500)}`,
      );
      return false;
    }
    return true;
  } catch (err) {
    console.error("Cache purge-everything request threw", err);
    return false;
  }
}

/**
 * Purges specific URLs. Answers whether every chunk landed, the same way `purgeCacheEverything`
 * does, so a caller whose work is not finished until the edge moves on can hold its state and
 * retry. A doco sync can ignore this and degrade to stale; a withdrawal of published data cannot.
 */
export async function purgeCacheUrls(urls: string[]): Promise<boolean> {
  if (urls.length === 0) return true;

  const targets = cachePurgeTargets(urls, env.CLOUDFLARE_CACHE_ORIGIN);

  const zoneId = env.CLOUDFLARE_ZONE_ID;
  const purgeToken = env.CLOUDFLARE_CACHE_PURGE_TOKEN;
  if (!zoneId || !purgeToken) {
    console.warn(
      `Cache purge skipped: CLOUDFLARE_ZONE_ID / CLOUDFLARE_CACHE_PURGE_TOKEN unset. ${targets.length.toString()} URL(s) would have been purged.`,
    );
    return false;
  }

  let purged = true;
  for (let i = 0; i < targets.length; i += PURGE_CHUNK_SIZE) {
    const chunk = targets.slice(i, i + PURGE_CHUNK_SIZE);
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${purgeToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ files: chunk }),
      });
      if (!res.ok) {
        const body = await res.text();
        console.error(
          `Cache purge failed (status ${res.status.toString()}): ${body.slice(0, 500)}`,
        );
        purged = false;
      }
    } catch (err) {
      console.error("Cache purge request threw", err);
      purged = false;
    }
  }
  return purged;
}
