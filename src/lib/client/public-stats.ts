/**
 * Reads one public stats payload, or null when it could not be read.
 *
 * Every public stats figure is read this way after hydration, so the request's terms are decided
 * once. `credentials: "omit"` is the load-bearing one: these endpoints are public and edge-cached,
 * and a request that carries the session cookie sends an identifier to a surface that has no use
 * for it and asks the cache to treat a shared response as private. That matters most on the doco
 * evidence rail, which is the one caller that opens inside a signed-in reader's own page.
 *
 * A failed read is null rather than a throw, because every caller answers it the same way: keep
 * the prerendered shell and show the unavailable notice in place of the figures. An aborted read
 * is null too, and callers must not paint that as a failure, so they check the signal.
 */
export async function readPublicStats<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const response = await fetch(url, { credentials: "omit", signal });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    // The network boundary. Unreachable, offline, aborted mid-flight: all of them mean the same
    // thing to a page whose figures are optional, and none of them may take the page down.
    return null;
  }
}
