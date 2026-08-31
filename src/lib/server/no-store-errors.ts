import type { Handle } from "@sveltejs/kit";

/**
 * An error response is never a cacheable artefact of this app.
 *
 * The edge Worker fetches upstream with `cacheEverything`, which gives a response carrying no
 * cache directive a default TTL by status code, and the cache key ignores cookies. Every route
 * that wants caching says so explicitly, but a load that throws never reaches its own
 * `setHeaders`, so a 404 raised by an auth guard would cache and be served to the next reader,
 * signed in or not, until the TTL expires.
 *
 * A handle rather than a fix in the routes, because the same shape is one `error()` away in every
 * load in the app, present and future. What it does not reach is a throw from the handle chain
 * itself: SvelteKit answers those outside the chain, where no hook can set a header on them.
 */
export const noStoreErrorsHandle: Handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  if (response.status < 400 || response.headers.has("cache-control")) return response;
  const uncacheable = new Response(response.body, response);
  uncacheable.headers.set("cache-control", "private, no-store");
  return uncacheable;
};
