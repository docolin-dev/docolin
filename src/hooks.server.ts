import type { Handle } from "@sveltejs/kit";
import { sequence } from "@sveltejs/kit/hooks";
import { adminGuardHandle } from "$lib/server/admin-guard";
import { authService } from "$lib/server/auth";
import { createAuthHandle } from "$lib/server/auth-handle";
import { createRequestDb, runWithDb } from "$lib/server/db";
import { createTrackingParamsHandle } from "$lib/server/tracking-params";
import { findUserByWorkosId } from "$lib/server/users";
import { locales } from "$paraglide/runtime";
import { paraglideMiddleware } from "$paraglide/server";

const trackingParamsHandle = createTrackingParamsHandle(locales);

// Paraglide reads the locale from the URL (default URL pattern: /de/* for DE,
// root for EN) and sets it in async-local storage for SSR so message functions
// resolve to the right locale per request. The `%paraglide.lang%` placeholder
// in app.html gets replaced with the active locale.
const paraglideHandle: Handle = ({ event, resolve }) =>
  paraglideMiddleware(event.request, ({ request: localizedRequest, locale }) => {
    event.request = localizedRequest;
    return resolve(event, {
      transformPageChunk: ({ html }) => html.replace("%paraglide.lang%", locale),
    });
  });

const authHandle = createAuthHandle({ authService, findUserByWorkosId });

// Per-request database handle. On Cloudflare a Neon WebSocket connection is
// request-scoped, so open one per request and bind it for the request's
// duration via async-local storage. We do NOT close the pool here: the runtime
// closes request I/O at the end of the invocation, which is *after* any
// `waitUntil` background work (e.g. the sync engine) that still needs it.
// Closing in a finally raced with that background work. Runs before authHandle,
// which queries the DB.
const dbHandle: Handle = ({ event, resolve }) => {
  const { db } = createRequestDb();
  return runWithDb(db, () => resolve(event));
};

export const handle = sequence(
  trackingParamsHandle,
  paraglideHandle,
  dbHandle,
  authHandle,
  adminGuardHandle,
);
