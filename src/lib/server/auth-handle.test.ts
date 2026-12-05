import { describe, expect, it } from "bun:test";
import { createAuthHandle, type AuthHandleDeps } from "./auth-handle";

function makeEvent(
  method: string,
  routeId: string | null,
): { request: Request; route: { id: string | null }; locals: App.Locals } {
  return {
    request: new Request("https://docolin.com/docolin/docolin/intro", { method }),
    route: { id: routeId },
    locals: {} as App.Locals,
  };
}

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
  });

  it("runs full auth on POST requests to public routes", async () => {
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
});
