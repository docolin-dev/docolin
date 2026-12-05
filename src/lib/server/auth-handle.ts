import type { Handle } from "@sveltejs/kit";
import { isSessionlessPublicGet } from "$lib/server/public-routes";

export interface AuthHandleDeps {
  authService: {
    withAuth: (request: Request) => Promise<{
      auth: App.Locals["auth"];
      refreshedSessionData?: string;
    }>;
    saveSession: (
      response: Response | undefined,
      sessionData: string,
    ) => Promise<{ headers?: Record<string, string | string[]> }>;
  };
  findUserByWorkosId: (workosId: string) => Promise<{
    user: NonNullable<App.Locals["dbUser"]>;
    personalOrg: App.Locals["personalOrg"];
  } | null>;
}

export function createAuthHandle(deps: AuthHandleDeps): Handle {
  return async ({ event, resolve }) => {
    // Public reader-independent GET/HEAD pages hydrate auth client-side via
    // /api/session. Skipping session checks here avoids an extra serial Neon
    // lookup for signed-in readers on uncached hits and keeps Set-Cookie off
    // edge-cached responses.
    if (isSessionlessPublicGet(event.request.method, event.route.id)) {
      event.locals.auth = { user: null };
      event.locals.dbUser = null;
      event.locals.personalOrg = null;
      return resolve(event);
    }

    const { auth, refreshedSessionData } = await deps.authService.withAuth(event.request);
    event.locals.auth = auth;

    // Resolve our own DB user/org on every authed request so every route can
    // distinguish "WorkOS-authed only" from "fully onboarded" without its own
    // DB query. One per-request select; cheap.
    if (auth.user) {
      const lookup = await deps.findUserByWorkosId(auth.user.id);
      event.locals.dbUser = lookup?.user ?? null;
      event.locals.personalOrg = lookup?.personalOrg ?? null;
    } else {
      event.locals.dbUser = null;
      event.locals.personalOrg = null;
    }

    let response = await resolve(event);

    if (refreshedSessionData) {
      const { headers } = await deps.authService.saveSession(undefined, refreshedSessionData);
      const setCookie = headers?.["Set-Cookie"] ?? headers?.["set-cookie"];
      if (setCookie) {
        response = new Response(response.body, response);
        // Never allow a response carrying a refreshed session cookie to be
        // stored in any shared cache, regardless of its existing Cache-Control.
        response.headers.set("cache-control", "private, no-store");
        for (const value of Array.isArray(setCookie) ? setCookie : [setCookie]) {
          response.headers.append("Set-Cookie", value);
        }
      }
    }

    return response;
  };
}
