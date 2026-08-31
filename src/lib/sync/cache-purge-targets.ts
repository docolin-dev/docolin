/**
 * Expands public purge URLs to the hostname where the edge Worker's upstream
 * fetch is actually cached. Keeping the public URL too keeps purges correct both
 * before and after the edge Worker is routed in front of the origin.
 */
export function cachePurgeTargets(urls: string[], cacheOrigin: string | undefined): string[] {
  const targets = new Set(urls);
  if (cacheOrigin === undefined || !URL.canParse(cacheOrigin)) return [...targets];

  const origin = new URL(cacheOrigin);
  if (origin.protocol !== "http:" && origin.protocol !== "https:") return [...targets];

  for (const value of urls) {
    if (!URL.canParse(value)) continue;
    const publicUrl = new URL(value);
    if (publicUrl.protocol !== "http:" && publicUrl.protocol !== "https:") continue;
    const mirroredUrl = new URL(origin.origin);
    mirroredUrl.pathname = publicUrl.pathname;
    mirroredUrl.search = publicUrl.search;
    targets.add(mirroredUrl.toString());
  }
  return [...targets];
}
