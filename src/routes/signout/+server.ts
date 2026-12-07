import type { RequestHandler } from "./$types";
import { authService } from "$lib/server/auth";
import { isSecureCookieContext, serializeSessionHintClearCookie } from "$lib/session-hint";
import { localizeHref } from "$paraglide/runtime";

export const GET: RequestHandler = async ({ locals, url }) => {
  const clearHint = serializeSessionHintClearCookie(isSecureCookieContext(url));

  if (!locals.auth.user) {
    // Clear the local wos-session cookie even when auth failed (e.g. a
    // transient WorkOS outage or expired/corrupt cookie) so explicit sign-out
    // never leaves behind a recoverable session that resurrects on /dashboard.
    const response = new Response(null, {
      status: 302,
      headers: {
        Location: localizeHref("/"),
        "Cache-Control": "private, no-store",
      },
    });
    const { headers } = await authService.clearSession(response);
    const setCookie = headers?.["Set-Cookie"] ?? headers?.["set-cookie"];
    if (setCookie) {
      for (const value of Array.isArray(setCookie) ? setCookie : [setCookie]) {
        response.headers.append("Set-Cookie", value);
      }
    }
    response.headers.append("Set-Cookie", clearHint);
    return response;
  }

  const returnTo = new URL("/", url.origin).toString();
  const { logoutUrl, headers } = await authService.signOut(locals.auth.sessionId, { returnTo });

  // Session-clearing redirect, per-user, must never be cached or replayed.
  const response = new Response(null, {
    status: 302,
    headers: {
      Location: logoutUrl,
      "Cache-Control": "private, no-store",
    },
  });

  const setCookie = headers?.["Set-Cookie"] ?? headers?.["set-cookie"];
  if (setCookie) {
    for (const value of Array.isArray(setCookie) ? setCookie : [setCookie]) {
      response.headers.append("Set-Cookie", value);
    }
  }
  response.headers.append("Set-Cookie", clearHint);

  return response;
};
