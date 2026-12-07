import { browser } from "$app/environment";
import {
  createSessionRefreshController,
  isSecureCookieContext,
  type RefreshSessionOptions,
} from "$lib/session-hint";
import type { SessionPayload } from "../../routes/api/session/+server";

// Browser-side session store. Hydrates from /api/session after first paint
// so that the cached server-rendered HTML never carries a specific user's
// auth, handle, or unread count. The navbar widgets read from `session`
// directly; an unauthed snapshot renders first, then swaps to the real
// values when the fetch resolves.
//
// Anonymous visitors carry no `docolin_session_hint` cookie, so refreshSession
// resolves locally with zero network requests. Signed-in readers fetch once on
// mount and throttle visibilitychange refetches to avoid hammering Neon on
// frequent tab switches; cross-tab signout clears the hint cookie and updates
// locally for free, while cross-tab signin, account switches (new per-login
// token), and incomplete onboarding bypass the throttle immediately.
//
// One singleton per browser document. Module-level $state is safe here
// because the only mutation site (refresh) is gated on `browser`; on the
// server every request just observes the empty default and renders the
// anonymous nav, which matches what we cache.

const EMPTY: SessionPayload = {
  auth: null,
  dbUser: null,
  inboxUnreadCount: 0,
};

export const session = $state<{
  value: SessionPayload;
  loaded: boolean;
  /** True only when the current state came from an actual `/api/session`
   *  response rather than a local hint-absent short-circuit. Used by the
   *  dashboard auth gate to self-heal pre-deploy or missing-hint sessions. */
  serverVerified: boolean;
  verifiedHint: string | null;
  verifiedAt: number | null;
}>({
  value: EMPTY,
  loaded: false,
  serverVerified: false,
  verifiedHint: null,
  verifiedAt: null,
});

export type { RefreshSessionOptions };

const runRefresh = createSessionRefreshController<SessionPayload>({
  empty: EMPTY,
  getState: () => ({
    value: session.value,
    loaded: session.loaded,
    serverVerified: session.serverVerified,
    verifiedHint: session.verifiedHint,
    verifiedAt: session.verifiedAt,
  }),
  setState: (next) => {
    session.value = next.value;
    session.loaded = next.loaded;
    session.serverVerified = next.serverVerified;
    session.verifiedHint = next.verifiedHint;
    session.verifiedAt = next.verifiedAt;
  },
  readCookies: () => document.cookie,
  writeCookie: (serializedCookie) => {
    document.cookie = serializedCookie;
  },
  isSecure: () => isSecureCookieContext(window.location),
  fetchSession: () =>
    fetch("/api/session", {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    }),
});

export function refreshSession(options: RefreshSessionOptions = {}): Promise<void> {
  if (!browser) return Promise.resolve();
  return runRefresh(options);
}
