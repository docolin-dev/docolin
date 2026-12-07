import { describe, expect, it } from "bun:test";
import {
  DASHBOARD_TRANSIENT_SUPPRESS_MS,
  ERROR_REFRESH_BACKOFF_MS,
  SESSION_HINT_COOKIE,
  SESSION_HINT_MAX_AGE_SECONDS,
  VISIBILITY_REFRESH_THROTTLE_MS,
  createSessionRefreshController,
  decideSessionRefresh,
  generateSessionHintValue,
  hasSessionHintCookie,
  isSecureCookieContext,
  isValidSessionHintValue,
  readCookieValue,
  readSessionHintCookie,
  resolveSessionFetchOutcome,
  serializeSessionHintClearCookie,
  serializeSessionHintSetCookie,
  shouldDashboardForceVerifySession,
  type SessionStoreSnapshot,
} from "./session-hint";

const HINT_A = "11111111-1111-4111-8111-111111111111";
const HINT_B = "22222222-2222-4222-8222-222222222222";
const HINT_MINTED = "33333333-3333-4333-8333-333333333333";

interface FakeSession {
  auth: { email: string } | null;
  dbUser: { handle: string } | null;
  clearHint?: boolean;
}

const EMPTY_SESSION: FakeSession = { auth: null, dbUser: null };

function createCookieJar(initial = ""): {
  read: () => string;
  write: (serialized: string) => void;
  setRaw: (raw: string) => void;
  writes: string[];
} {
  let raw = initial;
  const writes: string[] = [];
  return {
    read: () => raw,
    write: (serialized: string) => {
      writes.push(serialized);
      const firstPart = serialized.split(";")[0]?.trim() ?? "";
      const eq = firstPart.indexOf("=");
      if (eq === -1) return;
      const value = firstPart.slice(eq + 1);
      if (serialized.includes("Max-Age=0") || value === "") {
        raw = "";
      } else {
        raw = firstPart;
      }
    },
    setRaw: (next: string) => {
      raw = next;
    },
    writes,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function jsonResponse(
  body: FakeSession,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("session-hint cookie parsing", () => {
  it("matches the exact cookie name and valid token without prefix/suffix collisions", () => {
    expect(hasSessionHintCookie(null)).toBe(false);
    expect(hasSessionHintCookie("")).toBe(false);
    expect(hasSessionHintCookie(`other_docolin_session_hint=${HINT_A}`)).toBe(false);
    expect(hasSessionHintCookie(`docolin_session_hint_extra=${HINT_A}`)).toBe(false);
    expect(hasSessionHintCookie(`${SESSION_HINT_COOKIE}=0`)).toBe(false);
    expect(hasSessionHintCookie(`${SESSION_HINT_COOKIE}=1`)).toBe(false);
    expect(hasSessionHintCookie(`${SESSION_HINT_COOKIE}=`)).toBe(false);
    expect(hasSessionHintCookie(`foo=bar; ${SESSION_HINT_COOKIE}=${HINT_A}; baz=qux`)).toBe(true);
    expect(readSessionHintCookie(`a=1; ${SESSION_HINT_COOKIE}=${HINT_A}`)).toBe(HINT_A);
    expect(readCookieValue(`a=1; ${SESSION_HINT_COOKIE}=0`, SESSION_HINT_COOKIE)).toBe("0");
  });

  it("generates distinct valid opaque tokens and enforces token length and charset bounds", () => {
    const first = generateSessionHintValue();
    const second = generateSessionHintValue();
    expect(isValidSessionHintValue(first)).toBe(true);
    expect(isValidSessionHintValue(second)).toBe(true);
    expect(first).not.toBe(second);
    expect(isValidSessionHintValue("1234567")).toBe(false);
    expect(isValidSessionHintValue("12345678")).toBe(true);
    expect(isValidSessionHintValue("A".repeat(64))).toBe(true);
    expect(isValidSessionHintValue("A".repeat(65))).toBe(false);
    expect(isValidSessionHintValue("Az09_-Az")).toBe(true);
    expect(isValidSessionHintValue("abc defg")).toBe(false);
    expect(isValidSessionHintValue("abc;defg")).toBe(false);
    expect(isValidSessionHintValue("abc.defg")).toBe(false);
    expect(isValidSessionHintValue("abc/defg")).toBe(false);
    expect(isValidSessionHintValue("bad; Path=/")).toBe(false);
  });
});

describe("session-hint cookie serialization", () => {
  it("emits 400-day non-HttpOnly Lax cookies with Secure only over HTTPS", () => {
    const httpsSet = serializeSessionHintSetCookie(true, HINT_A);
    expect(httpsSet).toBe(
      `${SESSION_HINT_COOKIE}=${HINT_A}; Path=/; Max-Age=${String(SESSION_HINT_MAX_AGE_SECONDS)}; SameSite=Lax; Secure`,
    );
    expect(httpsSet).not.toContain("HttpOnly");

    const httpSet = serializeSessionHintSetCookie(false, HINT_A);
    expect(httpSet).not.toContain("Secure");

    // Rejects invalid token inputs by minting a fresh valid token instead.
    const sanitized = serializeSessionHintSetCookie(true, "bad; HttpOnly");
    expect(sanitized).not.toContain("bad;");
    expect(sanitized).not.toContain("HttpOnly");
    expect(readSessionHintCookie(sanitized.split(";")[0])).not.toBeNull();

    expect(serializeSessionHintClearCookie(true)).toBe(
      `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`,
    );
    expect(serializeSessionHintClearCookie(false)).toBe(
      `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`,
    );

    expect(isSecureCookieContext(new URL("https://docolin.com/callback"))).toBe(true);
    expect(isSecureCookieContext(new URL("http://localhost:5173/callback"))).toBe(false);
    expect(SESSION_HINT_MAX_AGE_SECONDS).toBe(400 * 24 * 60 * 60);
  });
});

describe("decideSessionRefresh", () => {
  it("clears locally without fetching when the hint cookie is absent", () => {
    expect(
      decideSessionRefresh({
        hint: null,
        lastFetchedHint: null,
        hasAuth: false,
        hasDbUser: false,
        lastFetchedAt: null,
        now: 1_000,
      }),
    ).toBe("clear");

    // Cross-tab signout: tab previously had auth, hint cookie was cleared.
    expect(
      decideSessionRefresh({
        hint: null,
        lastFetchedHint: HINT_A,
        hasAuth: true,
        hasDbUser: true,
        lastFetchedAt: 900,
        now: 1_000,
        minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS,
      }),
    ).toBe("clear");
  });

  it("fetches immediately on initial mount, cross-tab sign-in, account switch, or incomplete onboarding", () => {
    // Initial mount or cross-tab sign-in bypasses visibility throttle.
    expect(
      decideSessionRefresh({
        hint: HINT_A,
        lastFetchedHint: null,
        hasAuth: false,
        hasDbUser: false,
        lastFetchedAt: 900,
        now: 1_000,
        minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS,
      }),
    ).toBe("fetch");

    // Cross-tab account switch: sign out + sign in as another user produces a new token.
    expect(
      decideSessionRefresh({
        hint: HINT_B,
        lastFetchedHint: HINT_A,
        hasAuth: true,
        hasDbUser: true,
        lastFetchedAt: 900,
        now: 1_000,
        minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS,
      }),
    ).toBe("fetch");

    // Incomplete onboarding: user may have finished onboarding in another tab.
    expect(
      decideSessionRefresh({
        hint: HINT_A,
        lastFetchedHint: HINT_A,
        hasAuth: true,
        hasDbUser: false,
        lastFetchedAt: 900,
        now: 1_000,
        minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS,
      }),
    ).toBe("fetch");
  });

  it("throttles visibility refreshes for steady onboarded signed-in tabs within minIntervalMs", () => {
    expect(
      decideSessionRefresh({
        hint: HINT_A,
        lastFetchedHint: HINT_A,
        hasAuth: true,
        hasDbUser: true,
        lastFetchedAt: 10_000,
        now: 10_000 + VISIBILITY_REFRESH_THROTTLE_MS - 1,
        minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS,
      }),
    ).toBe("skip");

    expect(
      decideSessionRefresh({
        hint: HINT_A,
        lastFetchedHint: HINT_A,
        hasAuth: true,
        hasDbUser: true,
        lastFetchedAt: 10_000,
        now: 10_000 + VISIBILITY_REFRESH_THROTTLE_MS,
        minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS,
      }),
    ).toBe("fetch");

    // Transient auth failure (hint preserved, hasAuth: false) also honors
    // minIntervalMs for the same hint so tab switching does not hammer WorkOS.
    expect(
      decideSessionRefresh({
        hint: HINT_A,
        lastFetchedHint: HINT_A,
        hasAuth: false,
        hasDbUser: false,
        lastFetchedAt: 10_000,
        now: 10_000 + VISIBILITY_REFRESH_THROTTLE_MS - 1,
        minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS,
      }),
    ).toBe("skip");

    expect(
      decideSessionRefresh({
        hint: HINT_A,
        lastFetchedHint: HINT_A,
        hasAuth: false,
        hasDbUser: false,
        lastFetchedAt: 10_000,
        now: 10_000 + VISIBILITY_REFRESH_THROTTLE_MS,
        minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS,
      }),
    ).toBe("fetch");
  });

  it("always fetches when force is true", () => {
    expect(
      decideSessionRefresh({
        hint: null,
        lastFetchedHint: null,
        hasAuth: false,
        hasDbUser: false,
        lastFetchedAt: 10_000,
        now: 10_001,
        force: true,
        minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS,
      }),
    ).toBe("fetch");
  });
});

describe("resolveSessionFetchOutcome", () => {
  it("clears a stale hint locally only when the cookie is still the exact value sent", () => {
    expect(
      resolveSessionFetchOutcome({
        sentHint: HINT_A,
        sentRawHint: HINT_A,
        currentHint: HINT_A,
        currentRawHint: HINT_A,
        responseHasAuth: false,
        canRetry: true,
      }),
    ).toEqual({ kind: "commit", cookieAction: "clear", nextLastFetchedHint: null });

    // Malformed legacy cookie sent during a forced anonymous check also cleans up safely.
    expect(
      resolveSessionFetchOutcome({
        sentHint: null,
        sentRawHint: "0",
        currentHint: null,
        currentRawHint: "0",
        responseHasAuth: false,
        canRetry: true,
      }),
    ).toEqual({ kind: "commit", cookieAction: "clear", nextLastFetchedHint: null });
  });

  it("mints a hint client-side when an authenticated check started and finished without a hint", () => {
    expect(
      resolveSessionFetchOutcome({
        sentHint: null,
        sentRawHint: null,
        currentHint: null,
        currentRawHint: null,
        responseHasAuth: true,
        canRetry: true,
      }),
    ).toEqual({ kind: "commit", cookieAction: "mint", nextLastFetchedHint: null });
  });

  it("retries without clearing or committing stale account data when another tab completes a login mid-flight", () => {
    // Tab A polled with stale HINT_A while Tab B signed in with HINT_B.
    expect(
      resolveSessionFetchOutcome({
        sentHint: HINT_A,
        sentRawHint: HINT_A,
        currentHint: HINT_B,
        currentRawHint: HINT_B,
        responseHasAuth: false,
        canRetry: true,
      }),
    ).toEqual({ kind: "retry" });

    // Tab A polled with valid HINT_A while Tab B switched to HINT_B.
    expect(
      resolveSessionFetchOutcome({
        sentHint: HINT_A,
        sentRawHint: HINT_A,
        currentHint: HINT_B,
        currentRawHint: HINT_B,
        responseHasAuth: true,
        canRetry: true,
      }),
    ).toEqual({ kind: "retry" });

    // Forced missing-hint check as Account A while Tab B signed in as Account B with HINT_B.
    expect(
      resolveSessionFetchOutcome({
        sentHint: null,
        sentRawHint: null,
        currentHint: HINT_B,
        currentRawHint: HINT_B,
        responseHasAuth: true,
        canRetry: true,
      }),
    ).toEqual({ kind: "retry" });

    // Forced missing-hint check returning anonymous while Tab B signed in with HINT_B.
    expect(
      resolveSessionFetchOutcome({
        sentHint: null,
        sentRawHint: null,
        currentHint: HINT_B,
        currentRawHint: HINT_B,
        responseHasAuth: false,
        canRetry: true,
      }),
    ).toEqual({ kind: "retry" });

    // Once retry budget is exhausted, discard stale data without touching HINT_B.
    expect(
      resolveSessionFetchOutcome({
        sentHint: null,
        sentRawHint: null,
        currentHint: HINT_B,
        currentRawHint: HINT_B,
        responseHasAuth: true,
        canRetry: false,
      }),
    ).toEqual({ kind: "discard_clear" });
  });

  it("preserves the hint cookie and records lastFetchedHint when the server signals a transient auth failure (responseCanClearHint: false)", () => {
    expect(
      resolveSessionFetchOutcome({
        sentHint: HINT_A,
        sentRawHint: HINT_A,
        currentHint: HINT_A,
        currentRawHint: HINT_A,
        responseHasAuth: false,
        responseCanClearHint: false,
        canRetry: true,
      }),
    ).toEqual({ kind: "commit", cookieAction: "none", nextLastFetchedHint: HINT_A });
  });

  it("commits self-minted refresh hints in one round trip while still retrying on cross-tab login or discarding on signout", () => {
    // This response itself minted HINT_MINTED on a hintless refresh.
    expect(
      resolveSessionFetchOutcome({
        sentHint: null,
        sentRawHint: null,
        currentHint: HINT_MINTED,
        currentRawHint: HINT_MINTED,
        responseHint: HINT_MINTED,
        responseHasAuth: true,
        canRetry: true,
      }),
    ).toEqual({ kind: "commit", cookieAction: "none", nextLastFetchedHint: HINT_MINTED });

    // Another tab completed /callback with HINT_B after this response's headers landed.
    expect(
      resolveSessionFetchOutcome({
        sentHint: null,
        sentRawHint: null,
        currentHint: HINT_B,
        currentRawHint: HINT_B,
        responseHint: HINT_MINTED,
        responseHasAuth: true,
        canRetry: true,
      }),
    ).toEqual({ kind: "retry" });

    // Another tab completed /signout after this response's headers landed.
    expect(
      resolveSessionFetchOutcome({
        sentHint: null,
        sentRawHint: null,
        currentHint: null,
        currentRawHint: null,
        responseHint: HINT_MINTED,
        responseHasAuth: true,
        canRetry: true,
      }),
    ).toEqual({ kind: "discard_clear" });
  });

  it("discards stale authenticated data if another tab signed out mid-flight", () => {
    expect(
      resolveSessionFetchOutcome({
        sentHint: HINT_A,
        sentRawHint: HINT_A,
        currentHint: null,
        currentRawHint: null,
        responseHasAuth: true,
        canRetry: true,
      }),
    ).toEqual({ kind: "discard_clear" });
  });
});

function emptySnapshot(loaded = true): SessionStoreSnapshot<FakeSession> {
  return {
    value: EMPTY_SESSION,
    loaded,
    serverVerified: false,
    verifiedHint: null,
    verifiedAt: null,
  };
}

describe("createSessionRefreshController concurrency", () => {
  it("does not cancel an in-flight forced hint-absent verification when visibilitychange fires", async () => {
    let state = emptySnapshot(true);
    const jar = createCookieJar("");
    const firstFetch = deferred<Response>();
    const secondFetch = deferred<Response>();
    let fetchCount = 0;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      fetchSession: () => {
        fetchCount += 1;
        return fetchCount === 1 ? firstFetch.promise : secondFetch.promise;
      },
      generateHint: () => HINT_MINTED,
    });

    // Dashboard starts a forced check while no hint cookie exists.
    const forcedPromise = refresh({ force: true });
    expect(fetchCount).toBe(1);

    // User switches away and back to the tab while /api/session is still in flight.
    const visPromise = refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(visPromise).toBe(forcedPromise);

    firstFetch.resolve(
      jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
    );
    secondFetch.resolve(
      jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
    );
    await forcedPromise;

    expect(state).toMatchObject({
      value: { auth: { email: "a@example.com" }, dbUser: { handle: "alice" } },
      loaded: true,
      serverVerified: true,
      verifiedHint: HINT_MINTED,
    });
    expect(readSessionHintCookie(jar.read())).toBe(HINT_MINTED);
  });

  it("never overwrites a newer tab's login hint when a missing-hint check finishes late, and retries for the new account", async () => {
    let state = emptySnapshot(true);
    const jar = createCookieJar("");
    const firstFetch = deferred<Response>();
    const secondFetch = deferred<Response>();
    let fetchCount = 0;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      fetchSession: () => {
        fetchCount += 1;
        return fetchCount === 1 ? firstFetch.promise : secondFetch.promise;
      },
      generateHint: () => HINT_MINTED,
    });

    // Tab A starts a forced missing-hint check that authenticates as Account A.
    const checkPromise = refresh({ force: true });
    expect(fetchCount).toBe(1);

    // Meanwhile Tab B signs out and completes sign-in as Account B, installing HINT_B.
    jar.setRaw(`${SESSION_HINT_COOKIE}=${HINT_B}`);

    // Tab A's late Account A response arrives; it must NOT overwrite HINT_B or commit Account A.
    firstFetch.resolve(
      jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchCount).toBe(2);
    expect(jar.writes).toEqual([]);
    expect(readSessionHintCookie(jar.read())).toBe(HINT_B);

    secondFetch.resolve(
      jsonResponse({ auth: { email: "b@example.com" }, dbUser: { handle: "bob" } }),
    );
    await checkPromise;

    expect(state).toMatchObject({
      value: { auth: { email: "b@example.com" }, dbUser: { handle: "bob" } },
      loaded: true,
      serverVerified: true,
      verifiedHint: HINT_B,
    });
    expect(readSessionHintCookie(jar.read())).toBe(HINT_B);
    expect(jar.writes).toEqual([]);
  });

  it("cancels an in-flight hint-bearing fetch when another tab signs out and visibilitychange fires", async () => {
    let state: SessionStoreSnapshot<FakeSession> = {
      value: { auth: { email: "a@example.com" }, dbUser: { handle: "alice" } },
      loaded: true,
      serverVerified: true,
      verifiedHint: HINT_A,
      verifiedAt: 1_000,
    };
    const jar = createCookieJar(`${SESSION_HINT_COOKIE}=${HINT_A}`);
    const firstFetch = deferred<Response>();

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      fetchSession: () => firstFetch.promise,
    });

    const forcedPromise = refresh({ force: true });
    // Another tab signs out (clears hint cookie) and user returns to this tab.
    jar.setRaw("");
    await refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });

    expect(state).toEqual(emptySnapshot(true));

    // Stale authenticated response arrives late and must be discarded.
    firstFetch.resolve(
      jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
    );
    await forcedPromise;

    expect(state).toEqual(emptySnapshot(true));
  });

  it("keeps a superseded forced check pending until the replacement fetch commits", async () => {
    let state = emptySnapshot(true);
    const jar = createCookieJar("");
    const firstFetch = deferred<Response>();
    const secondFetch = deferred<Response>();
    let fetchCount = 0;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      fetchSession: () => {
        fetchCount += 1;
        return fetchCount === 1 ? firstFetch.promise : secondFetch.promise;
      },
    });

    // Tab A opens /dashboard without a hint and starts a forced check.
    let forcedSettled = false;
    const forcedPromise = refresh({ force: true }).then(() => {
      forcedSettled = true;
    });
    expect(fetchCount).toBe(1);

    // Tab B completes sign-in (setting HINT_B), and Tab A gains visibility
    // before the initial forced check returns.
    jar.setRaw(`${SESSION_HINT_COOKIE}=${HINT_B}`);
    const replacementPromise = refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(fetchCount).toBe(2);

    // The older forced request settles FIRST while the replacement is still pending.
    firstFetch.resolve(jsonResponse({ auth: null, dbUser: null, clearHint: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // The dashboard gate's forced promise must still be pending so it does not
    // prematurely bounce the signed-in user to /signin.
    expect(forcedSettled).toBe(false);

    secondFetch.resolve(
      jsonResponse({ auth: { email: "b@example.com" }, dbUser: { handle: "bob" } }),
    );
    await Promise.all([forcedPromise, replacementPromise]);

    expect(forcedSettled).toBe(true);
    expect(state).toMatchObject({
      value: { auth: { email: "b@example.com" }, dbUser: { handle: "bob" } },
      loaded: true,
      serverVerified: true,
      verifiedHint: HINT_B,
    });
  });

  it("preserves the hint cookie on a transient WorkOS refresh failure, throttles rapid tab switches, and recovers after the interval", async () => {
    let state = emptySnapshot(false);
    const jar = createCookieJar(`${SESSION_HINT_COOKIE}=${HINT_A}`);
    let fetchCount = 0;
    let clock = 10_000;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      now: () => clock,
      fetchSession: () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          // WorkOS refresh transiently failed while wos-session is still present.
          return Promise.resolve(jsonResponse({ auth: null, dbUser: null, clearHint: false }));
        }
        return Promise.resolve(
          jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
        );
      },
    });

    await refresh();
    expect(fetchCount).toBe(1);
    expect(state.value.auth).toBeNull();
    expect(state.verifiedHint).toBe(HINT_A);
    expect(state.verifiedAt).toBe(10_000);
    expect(readSessionHintCookie(jar.read())).toBe(HINT_A);
    expect(jar.writes).toEqual([]);

    // Rapid tab switches during the outage are throttled instead of hammering WorkOS.
    clock += 1_000;
    await refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    await refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(fetchCount).toBe(1);

    // Once the throttle window elapses, visibilitychange retries and recovers Account A.
    clock = 10_000 + VISIBILITY_REFRESH_THROTTLE_MS;
    await refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(fetchCount).toBe(2);
    expect(state).toEqual({
      value: { auth: { email: "a@example.com" }, dbUser: { handle: "alice" } },
      loaded: true,
      serverVerified: true,
      verifiedHint: HINT_A,
      verifiedAt: 10_000 + VISIBILITY_REFRESH_THROTTLE_MS,
    });
  });

  it("commits in a single round trip when a hintless refresh echoes its server-minted hint in x-session-hint", async () => {
    let state = emptySnapshot(true);
    const jar = createCookieJar("");
    let fetchCount = 0;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      fetchSession: () => {
        fetchCount += 1;
        // Browser applies the response's Set-Cookie before fetch() resolves.
        jar.setRaw(`${SESSION_HINT_COOKIE}=${HINT_MINTED}`);
        return Promise.resolve(
          jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }, 200, {
            "x-session-hint": HINT_MINTED,
          }),
        );
      },
    });

    await refresh({ force: true });
    expect(fetchCount).toBe(1);
    expect(jar.writes).toEqual([]);
    expect(readSessionHintCookie(jar.read())).toBe(HINT_MINTED);
    expect(state).toMatchObject({
      value: { auth: { email: "a@example.com" }, dbUser: { handle: "alice" } },
      loaded: true,
      serverVerified: true,
      verifiedHint: HINT_MINTED,
    });
  });

  it("re-verifies before minting when visibilitychange joins a hint-absent check after another tab signed out", async () => {
    let state = emptySnapshot(true);
    const jar = createCookieJar("");
    const firstFetch = deferred<Response>();
    const secondFetch = deferred<Response>();
    let fetchCount = 0;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      fetchSession: () => {
        fetchCount += 1;
        return fetchCount === 1 ? firstFetch.promise : secondFetch.promise;
      },
      generateHint: () => HINT_MINTED,
    });

    // Tab A starts a forced hint-absent check while still signed in.
    const forcedPromise = refresh({ force: true });
    expect(fetchCount).toBe(1);

    // Tab B completes /signout (wos-session cleared; hint remains absent),
    // and Tab A gains visibility before firstFetch responds.
    const visPromise = refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(visPromise).toBe(forcedPromise);

    // Stale authenticated response from before /signout arrives: must NOT commit
    // Account A or mint a hint without re-verifying once.
    firstFetch.resolve(
      jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchCount).toBe(2);
    expect(state.value.auth).toBeNull();
    expect(jar.writes).toEqual([]);

    secondFetch.resolve(jsonResponse({ auth: null, dbUser: null, clearHint: true }));
    await forcedPromise;

    expect(state).toMatchObject({
      value: { auth: null, dbUser: null, clearHint: true },
      loaded: true,
      serverVerified: true,
      verifiedHint: null,
    });
    expect(readSessionHintCookie(jar.read())).toBeNull();
    expect(jar.writes).toEqual([]);
  });

  it("applies a short 30s backoff on non-OK responses so 5xx outages are throttled yet recover before 5 minutes", async () => {
    let state = emptySnapshot(false);
    const jar = createCookieJar(`${SESSION_HINT_COOKIE}=${HINT_A}`);
    let fetchCount = 0;
    let clock = 10_000;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      now: () => clock,
      fetchSession: () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return Promise.resolve(
            jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
          );
        }
        if (fetchCount === 2) {
          // Simulated 502/500 during forced post-onboarding refresh.
          return Promise.resolve(new Response("upstream error", { status: 502 }));
        }
        return Promise.resolve(
          jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
        );
      },
    });

    await refresh();
    expect(fetchCount).toBe(1);
    expect(state.value.auth?.email).toBe("a@example.com");

    clock += 1_000;
    await refresh({ force: true });
    expect(fetchCount).toBe(2);
    expect(state).toEqual(emptySnapshot(true));

    // Rapid visibilitychange during a 5xx outage is throttled for 30 seconds.
    clock += 1_000;
    await refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(fetchCount).toBe(2);

    // Once the 30s backoff elapses (still well within 5 minutes), visibilitychange retries and recovers.
    clock = 11_000 + ERROR_REFRESH_BACKOFF_MS;
    await refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(fetchCount).toBe(3);
    expect(state).toEqual({
      value: { auth: { email: "a@example.com" }, dbUser: { handle: "alice" } },
      loaded: true,
      serverVerified: true,
      verifiedHint: HINT_A,
      verifiedAt: 11_000 + ERROR_REFRESH_BACKOFF_MS,
    });
  });

  it("coalesces visibilitychange during res.json() when the server already echoed its minted x-session-hint", async () => {
    let state = emptySnapshot(true);
    const jar = createCookieJar("");
    const bodyGate = deferred<FakeSession>();
    let fetchCount = 0;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      fetchSession: () => {
        fetchCount += 1;
        // Browser applies Set-Cookie as soon as response headers arrive,
        // before res.json() finishes streaming the body.
        jar.setRaw(`${SESSION_HINT_COOKIE}=${HINT_MINTED}`);
        const res = {
          ok: true,
          headers: new Headers({ "x-session-hint": HINT_MINTED }),
          json: () => bodyGate.promise,
        } as unknown as Response;
        return Promise.resolve(res);
      },
    });

    const forcedPromise = refresh({ force: true });
    // Let fetchSession() resolve so response headers are visible while json() is still pending.
    await Promise.resolve();
    expect(fetchCount).toBe(1);

    const visPromise = refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(visPromise).toBe(forcedPromise);
    expect(fetchCount).toBe(1);

    bodyGate.resolve({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } });
    await forcedPromise;

    expect(fetchCount).toBe(1);
    expect(state).toMatchObject({
      value: { auth: { email: "a@example.com" }, dbUser: { handle: "alice" } },
      loaded: true,
      serverVerified: true,
      verifiedHint: HINT_MINTED,
    });
  });

  it("applies 30s backoff on rejected fetchSession, preserves same-hint state, and clears stale identity on account switch", async () => {
    let state = emptySnapshot(false);
    const jar = createCookieJar(`${SESSION_HINT_COOKIE}=${HINT_A}`);
    let fetchCount = 0;
    let clock = 20_000;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      now: () => clock,
      fetchSession: () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return Promise.resolve(
            jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
          );
        }
        if (fetchCount === 2 || fetchCount === 4) {
          return Promise.reject(new TypeError("network offline"));
        }
        return Promise.resolve(
          jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
        );
      },
    });

    await refresh();
    expect(fetchCount).toBe(1);
    expect(state.value.auth?.email).toBe("a@example.com");

    // Network failure on a visibility refresh for the SAME hint preserves Account A
    // while applying the 30-second error backoff so rapid tab switches do not spam.
    clock += VISIBILITY_REFRESH_THROTTLE_MS;
    await refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(fetchCount).toBe(2);
    expect(state.value.auth?.email).toBe("a@example.com");
    expect(state.loaded).toBe(true);

    clock += 1_000;
    await refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(fetchCount).toBe(2);

    // After 30s, visibilitychange retries and succeeds.
    clock = 20_000 + VISIBILITY_REFRESH_THROTTLE_MS + ERROR_REFRESH_BACKOFF_MS;
    await refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(fetchCount).toBe(3);
    expect(state.value.auth?.email).toBe("a@example.com");

    // Another tab switches to Account B, then fetchSession rejects: must NOT keep
    // Account A's snapshot visible under Account B's cookie.
    jar.setRaw(`${SESSION_HINT_COOKIE}=${HINT_B}`);
    clock += 1_000;
    await refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS });
    expect(fetchCount).toBe(4);
    expect(state).toEqual(emptySnapshot(true));
  });

  it("retries once on non-OK response when another tab switched accounts mid-flight", async () => {
    let state = emptySnapshot(false);
    const jar = createCookieJar(`${SESSION_HINT_COOKIE}=${HINT_A}`);
    const firstFetch = deferred<Response>();
    let fetchCount = 0;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      fetchSession: () => {
        fetchCount += 1;
        if (fetchCount === 1) return firstFetch.promise;
        return Promise.resolve(
          jsonResponse({ auth: { email: "b@example.com" }, dbUser: { handle: "bob" } }),
        );
      },
    });

    const promise = refresh({ force: true });
    expect(fetchCount).toBe(1);

    // Another tab switches to Account B before Account A's request returns 500.
    jar.setRaw(`${SESSION_HINT_COOKIE}=${HINT_B}`);
    firstFetch.resolve(new Response("transient error", { status: 500 }));
    await promise;

    expect(fetchCount).toBe(2);
    expect(state).toMatchObject({
      value: { auth: { email: "b@example.com" }, dbUser: { handle: "bob" } },
      loaded: true,
      serverVerified: true,
      verifiedHint: HINT_B,
    });
  });

  it("re-verifies on repeated visibilitychange during hintless checks without discarding valid sessions or minting after signout", async () => {
    // Case 1: user switches tabs twice while still signed in -> re-verifies
    // again and repairs the hint once a clean round-trip completes.
    let state = emptySnapshot(true);
    const jar = createCookieJar("");
    const fetches = [deferred<Response>(), deferred<Response>(), deferred<Response>()];
    let fetchCount = 0;

    const refresh = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      readCookies: jar.read,
      writeCookie: jar.write,
      isSecure: () => true,
      fetchSession: () => {
        const next = fetches[fetchCount];
        fetchCount += 1;
        return next.promise;
      },
      generateHint: () => HINT_MINTED,
    });

    const forcedPromise = refresh({ force: true });
    expect(fetchCount).toBe(1);

    // First visibilitychange during attempt 1 triggers a recheck retry.
    expect(refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS })).toBe(forcedPromise);
    fetches[0].resolve(
      jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchCount).toBe(2);

    // Second visibilitychange during attempt 2 triggers another recheck rather
    // than discarding the valid session.
    expect(refresh({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS })).toBe(forcedPromise);
    fetches[1].resolve(
      jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchCount).toBe(3);
    expect(jar.writes).toEqual([]);

    fetches[2].resolve(
      jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
    );
    await forcedPromise;

    expect(fetchCount).toBe(3);
    expect(state).toMatchObject({
      value: { auth: { email: "a@example.com" }, dbUser: { handle: "alice" } },
      loaded: true,
      serverVerified: true,
      verifiedHint: HINT_MINTED,
    });
    expect(readSessionHintCookie(jar.read())).toBe(HINT_MINTED);

    // Case 2: another tab signs out before the second visibilitychange -> the
    // third recheck observes auth: null and never mints a stale hint.
    let state2 = emptySnapshot(true);
    const jar2 = createCookieJar("");
    const fetches2 = [deferred<Response>(), deferred<Response>(), deferred<Response>()];
    let fetchCount2 = 0;

    const refresh2 = createSessionRefreshController<FakeSession>({
      empty: EMPTY_SESSION,
      getState: () => state2,
      setState: (next) => {
        state2 = next;
      },
      readCookies: jar2.read,
      writeCookie: jar2.write,
      isSecure: () => true,
      fetchSession: () => {
        const next = fetches2[fetchCount2];
        fetchCount2 += 1;
        return next.promise;
      },
      generateHint: () => HINT_MINTED,
    });

    const forcedPromise2 = refresh2({ force: true });
    expect(refresh2({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS })).toBe(forcedPromise2);
    fetches2[0].resolve(
      jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchCount2).toBe(2);

    expect(refresh2({ minIntervalMs: VISIBILITY_REFRESH_THROTTLE_MS })).toBe(forcedPromise2);
    fetches2[1].resolve(
      jsonResponse({ auth: { email: "a@example.com" }, dbUser: { handle: "alice" } }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchCount2).toBe(3);

    fetches2[2].resolve(jsonResponse({ auth: null, dbUser: null, clearHint: true }));
    await forcedPromise2;

    expect(state2).toMatchObject({
      value: { auth: null, dbUser: null, clearHint: true },
      loaded: true,
      serverVerified: true,
      verifiedHint: null,
    });
    expect(readSessionHintCookie(jar2.read())).toBeNull();
    expect(jar2.writes).toEqual([]);
  });
});

describe("shouldDashboardForceVerifySession", () => {
  it("verifies unverified loads once, suppresses only recent exact-hint transient failures, and retries stale or changed hints", () => {
    const t0 = 50_000;

    expect(
      shouldDashboardForceVerifySession({
        serverVerified: false,
        currentHint: null,
        verifiedHint: null,
        verifiedAt: null,
        now: t0,
        attemptedVerify: false,
      }),
    ).toBe(true);

    expect(
      shouldDashboardForceVerifySession({
        serverVerified: false,
        currentHint: null,
        verifiedHint: null,
        verifiedAt: null,
        now: t0,
        attemptedVerify: true,
      }),
    ).toBe(false);

    // Already server-verified anonymous with no hint: redirect without re-checking.
    expect(
      shouldDashboardForceVerifySession({
        serverVerified: true,
        currentHint: null,
        verifiedHint: null,
        verifiedAt: t0,
        clearHint: true,
        now: t0 + 1_000,
        attemptedVerify: false,
      }),
    ).toBe(false);

    // Server just classified HINT_A as a transient failure: do not immediately
    // fire a duplicate /api/session call on an open dashboard.
    expect(
      shouldDashboardForceVerifySession({
        serverVerified: true,
        currentHint: HINT_A,
        verifiedHint: HINT_A,
        verifiedAt: t0,
        clearHint: false,
        now: t0 + 500,
        attemptedVerify: false,
      }),
    ).toBe(false);

    // Once the brief suppression window elapses (including after the 5-minute
    // throttle), navigating to /dashboard verifies once so recovered sessions
    // are not bounced to /signin.
    expect(
      shouldDashboardForceVerifySession({
        serverVerified: true,
        currentHint: HINT_A,
        verifiedHint: HINT_A,
        verifiedAt: t0,
        clearHint: false,
        now: t0 + DASHBOARD_TRANSIENT_SUPPRESS_MS,
        attemptedVerify: false,
      }),
    ).toBe(true);
    expect(
      shouldDashboardForceVerifySession({
        serverVerified: true,
        currentHint: HINT_A,
        verifiedHint: HINT_A,
        verifiedAt: t0,
        clearHint: false,
        now: t0 + VISIBILITY_REFRESH_THROTTLE_MS + 1_000,
        attemptedVerify: false,
      }),
    ).toBe(true);

    // Another window completed login (HINT_B !== HINT_A) even immediately after
    // a transient failure for HINT_A: verify once for the new login.
    expect(
      shouldDashboardForceVerifySession({
        serverVerified: true,
        currentHint: HINT_B,
        verifiedHint: HINT_A,
        verifiedAt: t0,
        clearHint: false,
        now: t0 + 500,
        attemptedVerify: false,
      }),
    ).toBe(true);

    // A fresh hint appeared after an earlier signed-out server check: verify once.
    expect(
      shouldDashboardForceVerifySession({
        serverVerified: true,
        currentHint: HINT_A,
        verifiedHint: null,
        verifiedAt: t0,
        clearHint: true,
        now: t0 + 500,
        attemptedVerify: false,
      }),
    ).toBe(true);
  });
});
