// Lightweight, non-HttpOnly cookie carrying a random per-login token that
// indicates this browser likely holds a signed-in session. Never trusted by
// the server for authentication: it only lets anonymous visitors skip calling
// `/api/session` on public page loads and lets open tabs detect cross-tab
// sign-in, sign-out, and account switches without polling.

export const SESSION_HINT_COOKIE = "docolin_session_hint";
export const SESSION_HINT_HEADER = "x-session-hint";
// Match WorkOS AuthKit's default 400-day wos-session cookie lifetime so valid
// sessions do not silently lose their client hint while still signed in.
export const SESSION_HINT_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
export const VISIBILITY_REFRESH_THROTTLE_MS = 5 * 60 * 1000;
export const ERROR_REFRESH_BACKOFF_MS = 30 * 1000;
export const DASHBOARD_TRANSIENT_SUPPRESS_MS = 10 * 1000;

const SESSION_HINT_MIN_LENGTH = 8;
const SESSION_HINT_MAX_LENGTH = 64;

function isSessionHintTokenChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 45 ||
    code === 95
  );
}

/** Reads an exact cookie value from a `Cookie` header or `document.cookie`. */
export function readCookieValue(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  for (const rawPair of cookieHeader.split(";")) {
    const pair = rawPair.trim();
    if (pair.length === 0) continue;
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    if (pair.slice(0, eq).trim() === name) {
      return pair.slice(eq + 1).trim();
    }
  }
  return null;
}

export function isValidSessionHintValue(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  if (value.length < SESSION_HINT_MIN_LENGTH || value.length > SESSION_HINT_MAX_LENGTH) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!isSessionHintTokenChar(value.charCodeAt(i))) return false;
  }
  return true;
}

export function generateSessionHintValue(): string {
  return crypto.randomUUID();
}

export function readSessionHintCookie(cookieHeader: string | null | undefined): string | null {
  const raw = readCookieValue(cookieHeader, SESSION_HINT_COOKIE);
  return isValidSessionHintValue(raw) ? raw : null;
}

export function hasSessionHintCookie(cookieHeader: string | null | undefined): boolean {
  return readSessionHintCookie(cookieHeader) !== null;
}

export function isSecureCookieContext(url: Pick<URL, "protocol">): boolean {
  return url.protocol === "https:";
}

export function serializeSessionHintSetCookie(
  secure: boolean,
  value: string = generateSessionHintValue(),
): string {
  const token = isValidSessionHintValue(value) ? value : generateSessionHintValue();
  return `${SESSION_HINT_COOKIE}=${token}; Path=/; Max-Age=${String(SESSION_HINT_MAX_AGE_SECONDS)}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function serializeSessionHintClearCookie(secure: boolean): string {
  return `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export type SessionRefreshAction = "fetch" | "clear" | "skip";

export interface SessionRefreshDecisionInput {
  hint: string | null;
  lastFetchedHint: string | null;
  hasAuth: boolean;
  hasDbUser: boolean;
  lastFetchedAt: number | null;
  errorBackoffUntil?: number | null;
  now: number;
  force?: boolean;
  minIntervalMs?: number;
}

/** Decides whether the client session store should hit `/api/session`, clear
 *  local auth state without a network call, or skip a throttled refresh. */
export function decideSessionRefresh(input: SessionRefreshDecisionInput): SessionRefreshAction {
  if (input.force === true) return "fetch";
  if (input.hint === null) return "clear";
  // Fetch immediately on initial mount, cross-tab sign-in, cross-tab account
  // switch (different per-login token), or incomplete onboarding so UI state
  // never lags behind another tab's auth changes. When the same hint already
  // settled (including a transient auth failure where the hint was preserved),
  // honor minIntervalMs to prevent rapid tab switching from hammering WorkOS.
  if (input.hint !== input.lastFetchedHint || (input.hasAuth && !input.hasDbUser)) {
    return "fetch";
  }
  if (
    input.minIntervalMs !== undefined &&
    input.minIntervalMs > 0 &&
    input.errorBackoffUntil !== undefined &&
    input.errorBackoffUntil !== null &&
    input.now < input.errorBackoffUntil
  ) {
    return "skip";
  }
  if (
    input.minIntervalMs !== undefined &&
    input.minIntervalMs > 0 &&
    input.lastFetchedAt !== null &&
    input.now - input.lastFetchedAt < input.minIntervalMs
  ) {
    return "skip";
  }
  return "fetch";
}

export interface SessionFetchOutcomeInput {
  sentHint: string | null;
  sentRawHint: string | null;
  currentHint: string | null;
  currentRawHint: string | null;
  /** Valid hint token echoed in `x-session-hint` when the server minted a
   *  paired hint alongside a hintless WorkOS session refresh. */
  responseHint?: string | null;
  responseHasAuth: boolean;
  /** True when the server confirmed the browser holds no recoverable session
   *  (signed out or permanently invalid cookie), false on a transient WorkOS
   *  refresh failure. Defaults to true. */
  responseCanClearHint?: boolean;
  canRetry: boolean;
}

export type SessionHintCookieAction = "none" | "clear" | "mint";

export type SessionFetchOutcome =
  | {
      kind: "commit";
      cookieAction: SessionHintCookieAction;
      nextLastFetchedHint: string | null;
    }
  | { kind: "discard_clear" }
  | { kind: "retry" };

/** Reconciles an in-flight `/api/session` response against the current hint
 *  cookie so cross-tab sign-in, sign-out, or account switches during a fetch
 *  cannot commit stale state or wipe a newer tab's login cookie. */
export function resolveSessionFetchOutcome(input: SessionFetchOutcomeInput): SessionFetchOutcome {
  const responseHint = input.responseHint ?? null;

  // Another tab signed out while this fetch was in flight (or cleared a
  // server-minted refresh hint before res.json() finished).
  if ((input.sentHint !== null || responseHint !== null) && input.currentHint === null) {
    return { kind: "discard_clear" };
  }

  // When a hintless refresh paired a freshly minted server hint with the
  // refreshed wos-session cookie and echoed it in `x-session-hint`, matching
  // that exact token in document.cookie means this response itself minted it,
  // so we can commit in one round trip instead of retrying.
  const matchedSelfMintedHint =
    input.sentHint === null &&
    input.responseHasAuth &&
    responseHint !== null &&
    input.currentHint === responseHint;

  // Another tab completed a login or account switch while this fetch was in
  // flight. Never commit stale account data or overwrite the newer hint;
  // retry against the new session.
  if (
    !matchedSelfMintedHint &&
    input.currentHint !== null &&
    input.currentHint !== input.sentHint
  ) {
    return input.canRetry ? { kind: "retry" } : { kind: "discard_clear" };
  }

  if (!input.responseHasAuth) {
    // Only clear the hint cookie if the server confirmed no recoverable WorkOS
    // session exists AND the hint still holds the exact raw value we sent,
    // ensuring neither a transient WorkOS outage nor a newer login's cookie
    // gets erased.
    const clearHintCookie =
      input.responseCanClearHint !== false &&
      input.sentRawHint !== null &&
      input.currentRawHint === input.sentRawHint;
    return {
      kind: "commit",
      cookieAction: clearHintCookie ? "clear" : "none",
      // Record the preserved hint on transient failures so visibilitychange
      // honors minIntervalMs instead of hammering /api/session during outages.
      nextLastFetchedHint:
        !clearHintCookie && input.responseCanClearHint === false ? input.currentHint : null,
    };
  }

  // Authenticated response when no valid hint existed before or after the
  // fetch (e.g. pre-deploy session or cleared non-HttpOnly cookies without a
  // WorkOS token refresh): mint the hint client-side.
  if (input.currentHint === null) {
    return {
      kind: "commit",
      cookieAction: "mint",
      nextLastFetchedHint: null,
    };
  }

  return {
    kind: "commit",
    cookieAction: "none",
    nextLastFetchedHint: input.currentHint,
  };
}

export interface DashboardVerifyDecisionInput {
  serverVerified: boolean;
  currentHint: string | null;
  verifiedHint: string | null;
  verifiedAt: number | null;
  clearHint?: boolean;
  now: number;
  suppressMs?: number;
  attemptedVerify: boolean;
}

/** Decides whether the `/dashboard` auth gate should force one `/api/session`
 *  verification before redirecting an unauthenticated visitor to `/signin`.
 *  Only suppresses a duplicate retry when the exact current hint was very
 *  recently classified as a transient outage (`clearHint === false`). */
export function shouldDashboardForceVerifySession(input: DashboardVerifyDecisionInput): boolean {
  if (input.attemptedVerify) return false;
  if (!input.serverVerified) return true;
  if (input.currentHint === null) return false;
  if (input.currentHint !== input.verifiedHint) return true;
  if (input.clearHint === false) {
    const suppressMs = input.suppressMs ?? DASHBOARD_TRANSIENT_SUPPRESS_MS;
    return input.verifiedAt === null || input.now - input.verifiedAt >= suppressMs;
  }
  return true;
}

export interface RefreshSessionOptions {
  /** Always hit `/api/session` (e.g. right after onboarding, inbox changes, or
   *  dashboard auth verification when the hint cookie is absent). */
  force?: boolean;
  /** Skip fetching when already signed in and fetched within this window. */
  minIntervalMs?: number;
}

export interface SessionStoreSnapshot<T> {
  value: T;
  loaded: boolean;
  serverVerified: boolean;
  verifiedHint: string | null;
  verifiedAt: number | null;
}

export interface SessionRefreshControllerDeps<
  T extends { auth: unknown; dbUser: unknown; clearHint?: boolean },
> {
  empty: T;
  getState: () => SessionStoreSnapshot<T>;
  setState: (next: SessionStoreSnapshot<T>) => void;
  readCookies: () => string;
  writeCookie: (serializedCookie: string) => void;
  isSecure: () => boolean;
  fetchSession: () => Promise<Response>;
  now?: () => number;
  generateHint?: () => string;
}

/** Creates the stateful session-refresh coordinator used by the client store.
 *  Kept framework-free so cross-tab and visibilitychange interleavings can be
 *  tested directly under `bun test`. */
export function createSessionRefreshController<
  T extends { auth: unknown; dbUser: unknown; clearHint?: boolean },
>(deps: SessionRefreshControllerDeps<T>): (options?: RefreshSessionOptions) => Promise<void> {
  const now = deps.now ?? (() => Date.now());
  const generateHint = deps.generateHint ?? generateSessionHintValue;

  let inFlight: Promise<void> | null = null;
  let inFlightHint: string | null = null;
  let recheckHintless = false;
  let lastFetchedAt: number | null = null;
  let lastFetchedHint: string | null = null;
  let errorBackoffUntil: number | null = null;
  let requestSeq = 0;

  function clearLocalSession(): void {
    deps.setState({
      value: deps.empty,
      loaded: true,
      serverVerified: false,
      verifiedHint: null,
      verifiedAt: null,
    });
    lastFetchedAt = null;
    lastFetchedHint = null;
    errorBackoffUntil = null;
  }

  function consumeHintlessRecheck(): boolean {
    if (!recheckHintless) return false;
    recheckHintless = false;
    return true;
  }

  return function refreshSession(options: RefreshSessionOptions = {}): Promise<void> {
    const force = options.force === true;
    const currentHint = readSessionHintCookie(deps.readCookies());
    const state = deps.getState();
    const action = decideSessionRefresh({
      hint: currentHint,
      lastFetchedHint,
      hasAuth: state.value.auth !== null,
      hasDbUser: state.value.dbUser !== null,
      lastFetchedAt,
      errorBackoffUntil,
      now: now(),
      force,
      minIntervalMs: options.minIntervalMs,
    });

    if (action === "clear") {
      // A forced hint-absent verification is already in flight (the hint did
      // not disappear mid-flight; it was already absent). Keep awaiting it so
      // a visibilitychange event does not cancel dashboard self-healing, but
      // ask the task to verify once more before minting in case another tab
      // signed out before this visibility event fired.
      if (inFlight !== null && inFlightHint === null) {
        recheckHintless = true;
        return inFlight;
      }
      requestSeq += 1;
      inFlight = null;
      inFlightHint = null;
      recheckHintless = false;
      clearLocalSession();
      return Promise.resolve();
    }
    if (action === "skip") {
      return Promise.resolve();
    }

    if (inFlight !== null && !force && inFlightHint === currentHint) {
      return inFlight;
    }

    const seq = ++requestSeq;
    inFlightHint = currentHint;
    recheckHintless = false;

    const task: Promise<void> = (async () => {
      // When a newer fetch supersedes this task (e.g. another tab finished
      // /callback and visibilitychange started a replacement fetch), await the
      // winning task so callers like the dashboard auth gate observe its
      // committed result instead of redirecting prematurely. On signout
      // cancellation (`action === "clear"`), `inFlight` is null so this
      // returns immediately.
      async function awaitSupersedingIfAny(): Promise<void> {
        const next = inFlight;
        if (next !== null && next !== task) {
          await next;
        }
      }

      try {
        let hintRetries = 0;
        let didHintlessRecheck = false;
        for (;;) {
          if (seq !== requestSeq) {
            await awaitSupersedingIfAny();
            return;
          }
          const initialCookies = deps.readCookies();
          const sentRawHint = readCookieValue(initialCookies, SESSION_HINT_COOKIE);
          const sentHint = readSessionHintCookie(initialCookies);
          inFlightHint = sentHint;

          let res: Response;
          let responseHint: string | null = null;
          let data: T;
          try {
            res = await deps.fetchSession();
            if (seq !== requestSeq) {
              await awaitSupersedingIfAny();
              return;
            }
            if (!res.ok) {
              const latestHint = readSessionHintCookie(deps.readCookies());
              if (latestHint === null) {
                clearLocalSession();
                return;
              }
              if (latestHint !== sentHint && hintRetries < 1) {
                hintRetries += 1;
                continue;
              }
              // Wipe local auth state on non-OK responses while applying a
              // short backoff for the same hint so sustained 5xx outages do
              // not hammer the Worker and DB on every tab switch, yet a
              // one-off error recovers well before the 5-minute throttle.
              deps.setState({
                value: deps.empty,
                loaded: true,
                serverVerified: false,
                verifiedHint: null,
                verifiedAt: null,
              });
              lastFetchedAt = null;
              lastFetchedHint = sentHint;
              errorBackoffUntil = sentHint !== null ? now() + ERROR_REFRESH_BACKOFF_MS : null;
              return;
            }
            const rawResponseHint = res.headers.get(SESSION_HINT_HEADER);
            responseHint = isValidSessionHintValue(rawResponseHint) ? rawResponseHint : null;
            if (sentHint === null && responseHint !== null) {
              // The browser already applied this response's server-minted
              // Set-Cookie before res.json() completes. Track it on
              // inFlightHint so a visibilitychange during body parsing
              // coalesces onto this request instead of launching a duplicate.
              inFlightHint = responseHint;
            }
            data = (await res.json()) as T;
          } catch {
            if (seq !== requestSeq) {
              await awaitSupersedingIfAny();
              return;
            }
            const latestHint = readSessionHintCookie(deps.readCookies());
            if (latestHint === null) {
              clearLocalSession();
              return;
            }
            if (latestHint !== sentHint && hintRetries < 1) {
              hintRetries += 1;
              continue;
            }
            const prev = deps.getState();
            if (prev.value.auth !== null && prev.verifiedHint !== latestHint) {
              deps.setState({
                value: deps.empty,
                loaded: true,
                serverVerified: false,
                verifiedHint: null,
                verifiedAt: null,
              });
            } else {
              deps.setState({
                ...prev,
                loaded: true,
              });
            }
            lastFetchedAt = null;
            lastFetchedHint = sentHint;
            errorBackoffUntil = sentHint !== null ? now() + ERROR_REFRESH_BACKOFF_MS : null;
            return;
          }
          if (seq !== requestSeq) {
            await awaitSupersedingIfAny();
            return;
          }

          const latestCookies = deps.readCookies();
          const outcome = resolveSessionFetchOutcome({
            sentHint,
            sentRawHint,
            currentHint: readSessionHintCookie(latestCookies),
            currentRawHint: readCookieValue(latestCookies, SESSION_HINT_COOKIE),
            responseHint,
            responseHasAuth: data.auth !== null,
            responseCanClearHint: data.clearHint !== false,
            canRetry: hintRetries < 1,
          });

          if (outcome.kind === "retry") {
            hintRetries += 1;
            continue;
          }
          if (outcome.kind === "discard_clear") {
            clearLocalSession();
            return;
          }

          if (outcome.cookieAction === "mint" && consumeHintlessRecheck()) {
            if (!didHintlessRecheck) {
              didHintlessRecheck = true;
              continue;
            }
            clearLocalSession();
            return;
          }

          let nextLastFetchedHint = outcome.nextLastFetchedHint;
          if (outcome.cookieAction === "clear") {
            deps.writeCookie(serializeSessionHintClearCookie(deps.isSecure()));
          } else if (outcome.cookieAction === "mint") {
            const minted = generateHint();
            deps.writeCookie(serializeSessionHintSetCookie(deps.isSecure(), minted));
            nextLastFetchedHint = minted;
          }

          const verifiedNow = now();
          deps.setState({
            value: data,
            loaded: true,
            serverVerified: true,
            verifiedHint: nextLastFetchedHint,
            verifiedAt: verifiedNow,
          });
          errorBackoffUntil = null;
          // Leave lastFetchedAt unset after a one-time missing-hint repair so
          // the next visibility check verifies once in case a plain signout
          // raced with the repair, then throttles normally afterward. Also
          // record lastFetchedAt when preserving a hint on a transient auth
          // failure so rapid tab switches during an outage honor minIntervalMs.
          const throttledTransientFailure =
            data.auth === null &&
            data.clearHint === false &&
            outcome.cookieAction === "none" &&
            nextLastFetchedHint !== null;
          lastFetchedAt =
            (data.auth !== null && outcome.cookieAction !== "mint") || throttledTransientFailure
              ? verifiedNow
              : null;
          lastFetchedHint = nextLastFetchedHint;
          return;
        }
      } finally {
        if (seq === requestSeq) {
          inFlight = null;
          inFlightHint = null;
          recheckHintless = false;
        }
      }
    })();

    inFlight = task;
    return task;
  };
}
