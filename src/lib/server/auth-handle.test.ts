import { describe, expect, it, mock } from "bun:test";
import { SessionEncryptionError, TokenRefreshError } from "@workos/authkit-session";
import {
  SESSION_HINT_COOKIE,
  SESSION_HINT_MAX_AGE_SECONDS,
  readSessionHintCookie,
} from "$lib/session-hint";
import {
  createAuthHandle,
  isExpectedAuthError,
  isTransientAuthError,
  type AuthHandleDeps,
} from "./auth-handle";

void mock.module("$env/dynamic/private", () => ({ env: {} }));

const VALID_HINT = "11111111-1111-4111-8111-111111111111";

function makeEvent(
  method: string,
  routeId: string | null,
  cookie?: string,
): { request: Request; route: { id: string | null }; locals: App.Locals } {
  const headers = new Headers();
  if (cookie !== undefined) headers.set("cookie", cookie);
  return {
    request: new Request("https://docolin.com/docolin/docolin/intro", { method, headers }),
    route: { id: routeId },
    locals: {} as App.Locals,
  };
}

describe("isTransientAuthError", () => {
  it("classifies decryption and permanent 4xx refresh errors as non-transient, and 401/408/429/5xx/network errors as transient", () => {
    expect(isTransientAuthError(new SessionEncryptionError("bad seal"))).toBe(false);
    expect(isTransientAuthError(new TokenRefreshError("invalid grant", { status: 400 }))).toBe(
      false,
    );
    expect(isTransientAuthError(new TokenRefreshError("forbidden", { status: 403 }))).toBe(false);
    expect(isTransientAuthError(new TokenRefreshError("not found", { status: 404 }))).toBe(false);
    expect(isTransientAuthError(new TokenRefreshError("unprocessable", { status: 422 }))).toBe(
      false,
    );
    expect(isTransientAuthError(new Error("Invalid token"))).toBe(false);

    expect(isTransientAuthError(new TokenRefreshError("invalid api key", { status: 401 }))).toBe(
      true,
    );
    expect(isTransientAuthError(new TokenRefreshError("timeout", { status: 408 }))).toBe(true);
    expect(isTransientAuthError(new TokenRefreshError("rate limited", { status: 429 }))).toBe(true);
    expect(isTransientAuthError(new TokenRefreshError("server error", { status: 500 }))).toBe(true);
    expect(isTransientAuthError(new TokenRefreshError("bad gateway", { status: 502 }))).toBe(true);
    expect(isTransientAuthError(new TokenRefreshError("unavailable", { status: 503 }))).toBe(true);
    expect(
      isTransientAuthError(new TokenRefreshError("network down", new TypeError("fetch failed"))),
    ).toBe(true);
  });
});

describe("createAuthHandle", () => {
  it("skips WorkOS and DB lookups on sessionless public GET/HEAD routes", async () => {
    let withAuthCalls = 0;
    let findUserCalls = 0;
    const deps: AuthHandleDeps = {
      authService: {
        withAuth: () => {
          withAuthCalls += 1;
          return Promise.resolve({ auth: { user: null } });
        },
        saveSession: () => Promise.resolve({}),
      },
      findUserByWorkosId: () => {
        findUserCalls += 1;
        return Promise.resolve(null);
      },
    };

    const handle = createAuthHandle(deps);
    const event = makeEvent("GET", "/[org=org]/[project]/[...path]");
    await handle({
      event: event as never,
      resolve: () => Promise.resolve(new Response("ok")),
    });

    expect(withAuthCalls).toBe(0);
    expect(findUserCalls).toBe(0);
    expect(event.locals.auth).toEqual({ user: null });
    expect(event.locals.dbUser).toBeNull();
    expect(event.locals.personalOrg).toBeNull();
    expect(event.locals.transientAuthFailure).toBe(false);
  });

  it("runs full auth on POST requests to public routes and propagates transientAuthFailure", async () => {
    let withAuthCalls = 0;
    let findUserCalls = 0;
    const fakeUser = { id: "user-1" } as NonNullable<App.Locals["dbUser"]>;
    const deps: AuthHandleDeps = {
      authService: {
        withAuth: () => {
          withAuthCalls += 1;
          return Promise.resolve({
            auth: { user: { id: "workos-1" } } as App.Locals["auth"],
          });
        },
        saveSession: () => Promise.resolve({}),
      },
      findUserByWorkosId: () => {
        findUserCalls += 1;
        return Promise.resolve({ user: fakeUser, personalOrg: null });
      },
    };

    const handle = createAuthHandle(deps);
    const event = makeEvent("POST", "/[org=org]/[project]/[...path]");
    await handle({
      event: event as never,
      resolve: () => Promise.resolve(new Response("ok")),
    });

    expect(withAuthCalls).toBe(1);
    expect(findUserCalls).toBe(1);
    expect(event.locals.dbUser).toBe(fakeUser);
    expect(event.locals.transientAuthFailure).toBe(false);

    const transientHandle = createAuthHandle({
      authService: {
        withAuth: () => Promise.resolve({ auth: { user: null }, transientAuthFailure: true }),
        saveSession: () => Promise.resolve({}),
      },
      findUserByWorkosId: () => Promise.resolve(null),
    });
    const transientEvent = makeEvent("GET", "/api/session");
    await transientHandle({
      event: transientEvent as never,
      resolve: () => Promise.resolve(new Response("ok")),
    });
    expect(transientEvent.locals.transientAuthFailure).toBe(true);
  });

  it("unconditionally forces private, no-store whenever Set-Cookie is attached on session refresh", async () => {
    const deps: AuthHandleDeps = {
      authService: {
        withAuth: () =>
          Promise.resolve({
            auth: { user: null },
            refreshedSessionData: "sealed-token",
          }),
        saveSession: () =>
          Promise.resolve({
            headers: { "Set-Cookie": "wos-session=abc; Path=/; HttpOnly; Secure" },
          }),
      },
      findUserByWorkosId: () => Promise.resolve(null),
    };

    const handle = createAuthHandle(deps);

    for (const initialHeader of [
      null,
      "public, max-age=0, s-maxage=300",
      "Public, s-maxage=300",
      "s-maxage=60",
    ]) {
      const event = makeEvent("GET", "/search");
      const res = await handle({
        event: event as never,
        resolve: () => {
          const headers = new Headers();
          if (initialHeader !== null) headers.set("cache-control", initialHeader);
          return Promise.resolve(new Response("ok", { headers }));
        },
      });

      expect(res.headers.get("set-cookie")).toContain("wos-session=abc");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  it("pairs the session hint cookie with a refreshed authenticated session and echoes x-session-hint when minting", async () => {
    const deps: AuthHandleDeps = {
      authService: {
        withAuth: () =>
          Promise.resolve({
            auth: { user: { id: "workos-1", email: "a@example.com" } } as App.Locals["auth"],
            refreshedSessionData: "sealed-token",
          }),
        saveSession: () =>
          Promise.resolve({
            headers: { "Set-Cookie": "wos-session=abc; Path=/; HttpOnly; Secure" },
          }),
      },
      findUserByWorkosId: () => Promise.resolve(null),
    };

    const handle = createAuthHandle(deps);

    // Existing valid hint token is preserved when renewing Max-Age.
    const resPreserve = await handle({
      event: makeEvent("GET", "/api/session", `${SESSION_HINT_COOKIE}=${VALID_HINT}`) as never,
      resolve: () => Promise.resolve(new Response("ok")),
    });
    const preserveCookies = resPreserve.headers.getSetCookie();
    expect(preserveCookies.some((c) => c.startsWith("wos-session=abc"))).toBe(true);
    expect(preserveCookies).toContain(
      `${SESSION_HINT_COOKIE}=${VALID_HINT}; Path=/; Max-Age=${String(SESSION_HINT_MAX_AGE_SECONDS)}; SameSite=Lax; Secure`,
    );
    expect(resPreserve.headers.get("x-session-hint")).toBeNull();
    expect(resPreserve.headers.get("cache-control")).toBe("private, no-store");

    // Missing hint on refresh mints a paired hint cookie AND echoes it in
    // x-session-hint so /api/session callers commit in one round trip while
    // keeping wos-session and docolin_session_hint paired across tabs.
    const resMint = await handle({
      event: makeEvent("GET", "/api/session") as never,
      resolve: () => Promise.resolve(new Response("ok")),
    });
    const mintCookies = resMint.headers.getSetCookie();
    expect(mintCookies.some((c) => c.startsWith("wos-session=abc"))).toBe(true);
    const mintHintCookie = mintCookies.find((c) => c.startsWith(`${SESSION_HINT_COOKIE}=`));
    expect(mintHintCookie).toBeDefined();
    const mintedToken = readSessionHintCookie(mintHintCookie?.split(";")[0]);
    expect(mintedToken).not.toBeNull();
    expect(resMint.headers.get("x-session-hint")).toBe(mintedToken);
    expect(resMint.headers.get("cache-control")).toBe("private, no-store");

    // When the handler already attached the hint cookie, authHandle does not duplicate it.
    const resNoDup = await handle({
      event: makeEvent("GET", "/api/session", `${SESSION_HINT_COOKIE}=${VALID_HINT}`) as never,
      resolve: () =>
        Promise.resolve(
          new Response("ok", {
            headers: {
              "Set-Cookie": `${SESSION_HINT_COOKIE}=${VALID_HINT}; Path=/; Max-Age=${String(SESSION_HINT_MAX_AGE_SECONDS)}; SameSite=Lax; Secure`,
            },
          }),
        ),
    });
    expect(
      resNoDup.headers.getSetCookie().filter((c) => c.startsWith(`${SESSION_HINT_COOKIE}=`)),
    ).toHaveLength(1);
  });

  it("never emits a hint Set-Cookie without a WorkOS session refresh, and preserves signout clears", async () => {
    const deps: AuthHandleDeps = {
      authService: {
        withAuth: () =>
          Promise.resolve({
            auth: { user: { id: "workos-1", email: "a@example.com" } } as App.Locals["auth"],
          }),
        saveSession: () => Promise.resolve({}),
      },
      findUserByWorkosId: () => Promise.resolve(null),
    };

    const handle = createAuthHandle(deps);

    // Non-refresh private response without a hint -> no racing server Set-Cookie
    // (missing hints are minted client-side after /api/session confirms auth).
    const privateRes = await handle({
      event: makeEvent("GET", "/dashboard/account") as never,
      resolve: () =>
        Promise.resolve(new Response("ok", { headers: { "cache-control": "private, no-store" } })),
    });
    expect(privateRes.headers.getSetCookie()).toEqual([]);

    // Signout clearing the hint is preserved untouched.
    const signoutRes = await handle({
      event: makeEvent("GET", "/signout") as never,
      resolve: () =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: {
              "cache-control": "private, no-store",
              "Set-Cookie": `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`,
            },
          }),
        ),
    });
    expect(signoutRes.headers.getSetCookie()).toEqual([
      `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`,
    ]);

    // Publicly cacheable response (e.g. /dashboard shell) -> must NOT attach Set-Cookie.
    const publicRes = await handle({
      event: makeEvent("GET", "/dashboard") as never,
      resolve: () =>
        Promise.resolve(
          new Response("ok", { headers: { "cache-control": "public, max-age=0, s-maxage=3600" } }),
        ),
    });
    expect(publicRes.headers.getSetCookie()).toEqual([]);
  });

  it("does not append refreshed wos-session or hint when /signout or /callback already set wos-session", async () => {
    const deps: AuthHandleDeps = {
      authService: {
        withAuth: () =>
          Promise.resolve({
            auth: { user: { id: "workos-a", email: "a@example.com" } } as App.Locals["auth"],
            refreshedSessionData: "refreshed-account-a",
          }),
        saveSession: () =>
          Promise.resolve({
            headers: { "Set-Cookie": "wos-session=refreshed-A; Path=/; HttpOnly; Secure" },
          }),
      },
      findUserByWorkosId: () => Promise.resolve(null),
    };

    const handle = createAuthHandle(deps);

    // /signout with an expired access token: must keep Max-Age=0 clear and never
    // append the refreshed wos-session after it.
    const signoutRes = await handle({
      event: makeEvent("GET", "/signout", `${SESSION_HINT_COOKIE}=${VALID_HINT}`) as never,
      resolve: () => {
        const headers = new Headers({
          Location: "https://api.workos.com/logout",
          "cache-control": "private, no-store",
        });
        headers.append("Set-Cookie", "wos-session=; Path=/; Max-Age=0; HttpOnly; Secure");
        headers.append(
          "Set-Cookie",
          `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`,
        );
        return Promise.resolve(new Response(null, { status: 302, headers }));
      },
    });
    expect(signoutRes.headers.getSetCookie()).toEqual([
      "wos-session=; Path=/; Max-Age=0; HttpOnly; Secure",
      `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`,
    ]);
    expect(signoutRes.headers.get("x-session-hint")).toBeNull();

    // /callback with an expired Account A cookie: must keep Account B's cookies
    // and never overwrite wos-session with Account A's refreshed token.
    const callbackRes = await handle({
      event: makeEvent("GET", "/callback") as never,
      resolve: () => {
        const headers = new Headers({
          Location: "/dashboard",
          "cache-control": "private, no-store",
        });
        headers.append("Set-Cookie", "wos-session=new-account-B; Path=/; HttpOnly; Secure");
        headers.append(
          "Set-Cookie",
          `${SESSION_HINT_COOKIE}=22222222-2222-4222-8222-222222222222; Path=/; Max-Age=${String(SESSION_HINT_MAX_AGE_SECONDS)}; SameSite=Lax; Secure`,
        );
        return Promise.resolve(new Response(null, { status: 302, headers }));
      },
    });
    expect(callbackRes.headers.getSetCookie()).toEqual([
      "wos-session=new-account-B; Path=/; HttpOnly; Secure",
      `${SESSION_HINT_COOKIE}=22222222-2222-4222-8222-222222222222; Path=/; Max-Age=${String(SESSION_HINT_MAX_AGE_SECONDS)}; SameSite=Lax; Secure`,
    ]);
    expect(callbackRes.headers.get("x-session-hint")).toBeNull();
  });

  it("removes ETag on refreshed responses so SvelteKit 304 handling cannot collapse multiple Set-Cookie headers", async () => {
    const deps: AuthHandleDeps = {
      authService: {
        withAuth: () =>
          Promise.resolve({
            auth: { user: { id: "workos-1", email: "a@example.com" } } as App.Locals["auth"],
            refreshedSessionData: "sealed-token",
          }),
        saveSession: () =>
          Promise.resolve({
            headers: { "Set-Cookie": "wos-session=abc; Path=/; HttpOnly; Secure" },
          }),
      },
      findUserByWorkosId: () => Promise.resolve(null),
    };

    const handle = createAuthHandle(deps);
    const res = await handle({
      event: makeEvent("GET", "/dashboard") as never,
      resolve: () =>
        Promise.resolve(
          new Response("<html>dashboard</html>", {
            headers: {
              "cache-control": "public, max-age=300, s-maxage=2592000",
              etag: '"shell-v1"',
            },
          }),
        ),
    });

    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.getSetCookie()).toHaveLength(2);
  });

  it("classifies expected auth errors separately from unexpected runtime errors", () => {
    expect(isExpectedAuthError(new SessionEncryptionError("bad seal"))).toBe(true);
    expect(isExpectedAuthError(new TokenRefreshError("invalid grant", { status: 400 }))).toBe(true);
    expect(isExpectedAuthError(new URIError("URI malformed"))).toBe(true);
    expect(isExpectedAuthError(new TypeError("unexpected bug"))).toBe(false);
    expect(isExpectedAuthError(new Error("generic failure"))).toBe(false);
    expect(isExpectedAuthError("raw string")).toBe(false);
  });

  it("preserves rotated session and paired hint cookies on 500 if findUserByWorkosId throws after refresh, and rethrows when unrefreshed", async () => {
    const originalConsoleError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };

    try {
      const refreshedHandle = createAuthHandle({
        authService: {
          withAuth: () =>
            Promise.resolve({
              auth: { user: { id: "workos-1", email: "a@example.com" } } as App.Locals["auth"],
              refreshedSessionData: "rotated-seal",
            }),
          saveSession: () =>
            Promise.resolve({
              headers: { "Set-Cookie": "wos-session=rotated-cookie; Path=/; HttpOnly; Secure" },
            }),
        },
        findUserByWorkosId: () => Promise.reject(new Error("db connection timeout")),
      });

      const res = await refreshedHandle({
        event: makeEvent("GET", "/api/session") as never,
        resolve: () => Promise.resolve(new Response("should not run")),
      });

      expect(res.status).toBe(500);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const setCookies = res.headers.getSetCookie();
      expect(setCookies.some((c) => c.startsWith("wos-session=rotated-cookie"))).toBe(true);
      const hintCookie = setCookies.find((c) => c.startsWith(`${SESSION_HINT_COOKIE}=`));
      expect(hintCookie).toBeDefined();
      const mintedToken = readSessionHintCookie(hintCookie?.split(";")[0]);
      expect(mintedToken).not.toBeNull();
      expect(res.headers.get("x-session-hint")).toBe(mintedToken);
      expect(logged).toEqual([["[auth] user lookup failed after session refresh:", "Error"]]);

      const unrefreshedHandle = createAuthHandle({
        authService: {
          withAuth: () =>
            Promise.resolve({
              auth: { user: { id: "workos-1", email: "a@example.com" } } as App.Locals["auth"],
            }),
          saveSession: () => Promise.resolve({}),
        },
        findUserByWorkosId: () => Promise.reject(new Error("db connection timeout")),
      });

      let threw = false;
      try {
        await unrefreshedHandle({
          event: makeEvent("GET", "/api/session") as never,
          resolve: () => Promise.resolve(new Response("should not run")),
        });
      } catch (err) {
        threw = err instanceof Error && err.message === "db connection timeout";
      }
      expect(threw).toBe(true);
    } finally {
      console.error = originalConsoleError;
    }
  });
});

describe("/api/session hint cookie policy", () => {
  it("always responds private, no-store, never emits Set-Cookie, and only suppresses clearHint on transient auth failures", async () => {
    const { GET } = await import("../../routes/api/session/+server");

    const invoke = async (opts: {
      userEmail: string | null;
      transientAuthFailure?: boolean;
      cookie?: string;
    }): Promise<Response> => {
      const url = new URL("https://docolin.com/api/session");
      const headers = new Headers();
      if (opts.cookie !== undefined) headers.set("cookie", opts.cookie);
      return await GET({
        locals: {
          auth: { user: opts.userEmail ? { email: opts.userEmail } : null },
          dbUser: null,
          personalOrg: null,
          transientAuthFailure: opts.transientAuthFailure ?? false,
        },
        request: new Request(url, { headers }),
        url,
      } as never);
    };

    const cases: {
      userEmail: string | null;
      transientAuthFailure?: boolean;
      cookie?: string;
      expectedClearHint: boolean;
    }[] = [
      { userEmail: "a@example.com", expectedClearHint: false },
      {
        userEmail: "a@example.com",
        cookie: `${SESSION_HINT_COOKIE}=1`,
        expectedClearHint: false,
      },
      {
        userEmail: null,
        cookie: `${SESSION_HINT_COOKIE}=${VALID_HINT}`,
        expectedClearHint: true,
      },
      {
        // Permanently expired, revoked, or corrupt wos-session cookie:
        // transientAuthFailure is false even though wos-session was sent, so
        // clearHint is true and the browser stops polling /api/session.
        userEmail: null,
        transientAuthFailure: false,
        cookie: `${SESSION_HINT_COOKIE}=${VALID_HINT}; wos-session=expired-or-corrupt`,
        expectedClearHint: true,
      },
      {
        // Genuine transient WorkOS refresh failure: preserve the hint so
        // the session can recover once WorkOS is reachable again.
        userEmail: null,
        transientAuthFailure: true,
        cookie: `${SESSION_HINT_COOKIE}=${VALID_HINT}; wos-session=sealed-token`,
        expectedClearHint: false,
      },
      { userEmail: null, expectedClearHint: true },
    ];

    for (const opts of cases) {
      const res = await invoke(opts);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.getSetCookie()).toEqual([]);
      const body = (await res.json()) as { clearHint?: boolean };
      expect(body.clearHint).toBe(opts.expectedClearHint);
    }
  });
});

describe("/signout anonymous fallback", () => {
  it("clears both wos-session and docolin_session_hint even when auth failed transiently", async () => {
    const { env } = await import("$lib/server/env");
    const prev = { ...env };
    env.WORKOS_CLIENT_ID = "client_test_123";
    env.WORKOS_API_KEY = "sk_test_123";
    env.WORKOS_REDIRECT_URI = "https://docolin.com/callback";
    env.WORKOS_COOKIE_PASSWORD = "0123456789abcdef0123456789abcdef";

    try {
      const { GET } = await import("../../routes/signout/+server");
      const url = new URL("https://docolin.com/signout");
      const res = await GET({
        locals: {
          auth: { user: null },
          dbUser: null,
          personalOrg: null,
          transientAuthFailure: true,
        },
        url,
      } as never);

      expect(res.status).toBe(302);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const setCookies = res.headers.getSetCookie();
      expect(setCookies.some((c) => c.startsWith("wos-session=;") && c.includes("Max-Age=0"))).toBe(
        true,
      );
      expect(setCookies).toContain(
        `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure`,
      );
    } finally {
      for (const key of [
        "WORKOS_CLIENT_ID",
        "WORKOS_API_KEY",
        "WORKOS_REDIRECT_URI",
        "WORKOS_COOKIE_PASSWORD",
      ] as const) {
        if (Object.hasOwn(prev, key)) {
          env[key] = prev[key];
        } else {
          Reflect.deleteProperty(env, key);
        }
      }
    }
  });
});

describe("createAuthHandle fail-closed Cache-Control", () => {
  const anonDeps: AuthHandleDeps = {
    authService: {
      withAuth: () => Promise.resolve({ auth: { user: null } }),
      saveSession: () => Promise.resolve({}),
    },
    findUserByWorkosId: () => Promise.resolve(null),
  };

  it("sets private, no-store on session-reading GET responses that omit Cache-Control", async () => {
    const handle = createAuthHandle(anonDeps);
    const event = makeEvent("GET", "/onboarding");
    const res = await handle({
      event: event as never,
      resolve: () =>
        Promise.resolve(new Response(null, { status: 302, headers: { location: "/signin" } })),
    });

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/signin");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("forces private, no-store on unsafe-method responses even if downstream set a public header", async () => {
    const handle = createAuthHandle(anonDeps);
    const event = makeEvent("POST", "/dashboard/mcp");
    const res = await handle({
      event: event as never,
      resolve: () =>
        Promise.resolve(
          new Response("token", {
            status: 200,
            headers: { "cache-control": "public, max-age=0, s-maxage=3600" },
          }),
        ),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("preserves explicit Cache-Control on session-reading GET public shells and sessionless public GETs", async () => {
    const handle = createAuthHandle(anonDeps);
    const shellEvent = makeEvent("GET", "/dashboard");
    const shellRes = await handle({
      event: shellEvent as never,
      resolve: () =>
        Promise.resolve(
          new Response("shell", {
            status: 200,
            headers: { "cache-control": "public, max-age=0, s-maxage=3600" },
          }),
        ),
    });
    expect(shellRes.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=3600");

    const publicEvent = makeEvent("GET", "/[org=org]/[project]/[...path]");
    const publicRes = await handle({
      event: publicEvent as never,
      resolve: () => Promise.resolve(new Response("doco", { status: 200 })),
    });
    expect(publicRes.headers.get("cache-control")).toBeNull();
  });
});
