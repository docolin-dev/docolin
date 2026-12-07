import { json } from "@sveltejs/kit";
import { and, count, eq, isNull } from "drizzle-orm";
import type { RequestHandler } from "./$types";
import { db } from "$lib/server/db";
import { inboxMessages } from "$lib/server/db/schema";

// Per-user session payload consumed by the client-side session store. Split
// out from `+layout.server.ts` so the public doco / project / org HTML can
// be edge-cached without baking any reader's identity into the response.
// `private, no-store` keeps this response off shared caches and out of the
// browser cache so signout / signin reflect immediately on next fetch.
//
// This endpoint intentionally does not emit `Set-Cookie` for
// `docolin_session_hint`: a late response from an older tab could otherwise
// race with a newer tab's `/callback` login and overwrite or erase its hint.
// Missing and stale hints are reconciled client-side against `document.cookie`.

export interface SessionPayload {
  auth: { email: string } | null;
  dbUser: {
    handle: string;
    displayName: string | null;
    isPlatformAdmin: boolean;
  } | null;
  inboxUnreadCount: number;
  /** True when the server confirmed no recoverable WorkOS session exists
   *  (signed out, corrupt/rotated cookie, or permanently rejected refresh
   *  token), authorizing the client to clear a stale `docolin_session_hint`.
   *  False on a transient WorkOS refresh outage so recoverable sessions keep
   *  their hint and retry after the throttle window or on the next load. */
  clearHint?: boolean;
}

export const GET: RequestHandler = async ({ locals }) => {
  const headers = new Headers({ "cache-control": "private, no-store" });

  let inboxUnreadCount = 0;
  if (locals.dbUser) {
    const rows = await db
      .select({ c: count() })
      .from(inboxMessages)
      .where(
        and(
          eq(inboxMessages.userId, locals.dbUser.id),
          isNull(inboxMessages.readAt),
          isNull(inboxMessages.doneAt),
        ),
      );
    inboxUnreadCount = rows[0]?.c ?? 0;
  }

  const payload: SessionPayload = {
    auth: locals.auth.user ? { email: locals.auth.user.email } : null,
    dbUser: locals.dbUser
      ? {
          handle: locals.dbUser.handle,
          displayName: locals.dbUser.displayName,
          isPlatformAdmin: locals.dbUser.isPlatformAdmin,
        }
      : null,
    inboxUnreadCount,
    clearHint: !locals.auth.user && !locals.transientAuthFailure,
  };
  return json(payload, { headers });
};
