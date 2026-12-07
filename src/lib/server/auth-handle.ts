import type { Handle } from "@sveltejs/kit";
import { SessionEncryptionError, TokenRefreshError } from "@workos/authkit-session";
import { isSessionlessPublicGet } from "$lib/server/public-routes";
import {
  SESSION_HINT_COOKIE,
  SESSION_HINT_HEADER,
  generateSessionHintValue,
  isSecureCookieContext,
  readSessionHintCookie,
  serializeSessionHintSetCookie,
} from "$lib/session-hint";

export interface AuthHandleDeps {
  authService: {
    withAuth: (request: Request) => Promise<{
      auth: App.Locals["auth"];
      refreshedSessionData?: string;
      transientAuthFailure?: boolean;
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

/** Classifies WorkOS session validation/refresh errors as transient (5xx, 401
 *  invalid API key, 408, 429, or network failure where the existing
 *  wos-session cookie can still recover) versus permanent (corrupt/tampered
 *  seal, rotated cookie password, or 400/403/404/422 invalid_grant/revoked
 *  refresh token). */
export function isTransientAuthError(error: unknown): boolean {
  if (error instanceof SessionEncryptionError) return false;

  if (error instanceof TokenRefreshError) {
    const cause = error.cause;
    if (cause !== null && typeof cause === "object" && "status" in cause) {
      const status = (cause as { status?: unknown }).status;
      if (typeof status === "number") {
        return status === 401 || status === 408 || status === 429 || status >= 500;
      }
    }
    return true;
  }

  return false;
}

function extractSetCookieName(headerValue: string): string | null {
  const eq = headerValue.indexOf("=");
  if (eq <= 0) return null;
  const name = headerValue.slice(0, eq).trim();
  return name.length > 0 ? name : null;
}

function responseSetsAnyCookie(response: Response, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  return response.headers.getSetCookie().some((cookie) => {
    const name = extractSetCookieName(cookie);
    return name !== null && names.has(name);
  });
}

function hasSessionHintSetCookie(response: Response): boolean {
  return response.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_HINT_COOKIE}=`));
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
      event.locals.transientAuthFailure = false;
      return resolve(event);
    }

    const { auth, refreshedSessionData, transientAuthFailure } = await deps.authService.withAuth(
      event.request,
    );
    event.locals.auth = auth;
    event.locals.transientAuthFailure = Boolean(transientAuthFailure);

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

    // Only emit a hint Set-Cookie from authHandle when WorkOS itself writes a
    // refreshed wos-session cookie so the two cookies always stay paired.
    // Missing hints without a token refresh are repaired client-side after
    // /api/session confirms auth, preventing late non-refresh responses from
    // overwriting a newer tab's login cookie.
    if (refreshedSessionData) {
      const { headers } = await deps.authService.saveSession(undefined, refreshedSessionData);
      const setCookie = headers?.["Set-Cookie"] ?? headers?.["set-cookie"];
      if (setCookie) {
        const refreshedCookies = Array.isArray(setCookie) ? setCookie : [setCookie];
        const refreshedCookieNames = new Set<string>();
        for (const value of refreshedCookies) {
          const name = extractSetCookieName(value);
          if (name !== null) refreshedCookieNames.add(name);
        }

        // If the route handler itself already wrote wos-session (e.g. /signout
        // clearing it or /callback replacing it with a new account), let the
        // route own both wos-session and docolin_session_hint so a stale
        // pre-handler refresh never resurrects signout or overwrites login.
        if (!responseSetsAnyCookie(response, refreshedCookieNames)) {
          response = new Response(response.body, response);
          // Never allow a response carrying a refreshed session cookie to be
          // stored in any shared cache, regardless of its existing Cache-Control.
          response.headers.set("cache-control", "private, no-store");
          // Remove any ETag so SvelteKit's post-hook 304 check cannot copy
          // multiple Set-Cookie headers through Headers.get() and drop the
          // paired hint cookie on the wire.
          response.headers.delete("etag");
          for (const value of refreshedCookies) {
            response.headers.append("Set-Cookie", value);
          }
          if (auth.user && !hasSessionHintSetCookie(response)) {
            const existingHint = readSessionHintCookie(event.request.headers.get("cookie"));
            const token = existingHint ?? generateSessionHintValue();
            const secure = isSecureCookieContext(new URL(event.request.url));
            // Always pair docolin_session_hint with a refreshed wos-session
            // cookie so late renewals never leave another tab's hint attached to
            // this session. Preserve an existing valid token so routine refreshes
            // do not invalidate other tabs' visibility throttle; when minting for
            // a hintless request, echo the token in x-session-hint so /api/session
            // callers recognize it as self-minted and commit in one round trip.
            response.headers.append("Set-Cookie", serializeSessionHintSetCookie(secure, token));
            if (!existingHint) {
              response.headers.set(SESSION_HINT_HEADER, token);
            }
          }
        }
      }
    }

    return response;
  };
}
