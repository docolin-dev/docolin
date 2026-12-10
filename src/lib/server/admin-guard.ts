import { error, type Handle } from "@sveltejs/kit";

const ADMIN_ROUTE_ROOT = "/dashboard/admin";
export const ADMIN_CACHE_CONTROL = "private, no-store";

/** Whether a SvelteKit route id belongs to the platform-admin surface. */
export function isAdminRouteId(routeId: string | null): boolean {
  if (routeId === null) return false;
  return routeId === ADMIN_ROUTE_ROOT || routeId.startsWith(`${ADMIN_ROUTE_ROOT}/`);
}

/** Returns the signed-in platform admin, or throws 404 so the existence of
 *  admin routes is not revealed. Every admin server load calls this directly
 *  before touching the database, because SvelteKit runs layout and page loads
 *  concurrently and can skip layout loads on `__data.json` requests. */
export function requirePlatformAdmin(locals: App.Locals): NonNullable<App.Locals["dbUser"]> {
  const user = locals.dbUser;
  if (!user?.isPlatformAdmin) error(404, "Not Found");
  return user;
}

function withAdminCacheControl(response: Response): Response {
  if (response.headers.get("cache-control") === ADMIN_CACHE_CONTROL) {
    return response;
  }
  const locked = new Response(response.body, response);
  locked.headers.set("cache-control", ADMIN_CACHE_CONTROL);
  return locked;
}

function deniedAdminResponse(request: Request): Response {
  // Enhanced SvelteKit forms (`use:enhance`) deserialize action responses as
  // JSON and turn non-JSON bodies into a generic 500 error. Return a valid
  // ActionResult error payload so expired admin sessions display 404 cleanly.
  const isEnhancedAction =
    request.method.toUpperCase() === "POST" && request.headers.get("x-sveltekit-action") === "true";

  if (isEnhancedAction) {
    return new Response(
      JSON.stringify({
        type: "error",
        status: 404,
        error: { message: "Not Found" },
      }),
      {
        status: 404,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": ADMIN_CACHE_CONTROL,
        },
      },
    );
  }

  return new Response("Not Found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": ADMIN_CACHE_CONTROL,
    },
  });
}

/** Route-level defense in depth for `/dashboard/admin/**`. Runs after
 *  `authHandle` so `locals.dbUser` is populated and any refreshed session
 *  cookies still attach on the outer response. Matches on `event.route.id`
 *  (already delocalized and stripped of `/__data.json` by SvelteKit), covering
 *  HTML SSR, `__data.json`, localized prefixes (`/de`, `/fr`), and POST form
 *  actions uniformly. */
export const adminGuardHandle: Handle = async ({ event, resolve }) => {
  if (!isAdminRouteId(event.route.id)) {
    return resolve(event);
  }

  if (!event.locals.dbUser?.isPlatformAdmin) {
    const method = event.request.method.toUpperCase();
    const isHtmlNavigation = !event.isDataRequest && (method === "GET" || method === "HEAD");
    if (!isHtmlNavigation) {
      // Return directly rather than throwing so `authHandle` post-processing
      // still runs and the 404 always carries `private, no-store`.
      return deniedAdminResponse(event.request);
    }

    // Let HTML GET/HEAD flow through `resolve` so `+layout.server.ts` renders
    // the normal localized `+error.svelte` 404 page (every child load also
    // checks `requirePlatformAdmin` before touching the DB). Fail closed if
    // anything other than a 404 comes back (e.g. a future layout reset).
    const response = await resolve(event);
    if (response.status !== 404) {
      void response.body?.cancel();
      return deniedAdminResponse(event.request);
    }
    return withAdminCacheControl(response);
  }

  return withAdminCacheControl(await resolve(event));
};
