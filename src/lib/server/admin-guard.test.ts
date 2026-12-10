import { afterEach, describe, expect, it, mock } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { neonConfig } from "@neondatabase/serverless";
import { isActionFailure, isHttpError } from "@sveltejs/kit";
import {
  ADMIN_CACHE_CONTROL,
  adminGuardHandle,
  isAdminRouteId,
  requirePlatformAdmin,
} from "./admin-guard";
import { createAuthHandle, type AuthHandleDeps } from "./auth-handle";

void mock.module("$env/dynamic/private", () => ({ env: {} }));
void mock.module("$app/environment", () => ({
  browser: false,
  building: false,
  dev: false,
  version: "test-build-1",
}));

const { createRequestDb, runWithDb } = await import("./db");

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const originalFetchFunction = neonConfig.fetchFunction as FetchFn | undefined;

afterEach(() => {
  neonConfig.fetchFunction = originalFetchFunction;
});

const ADMIN_ROUTE_IDS = [
  "/dashboard/admin",
  "/dashboard/admin/claims",
  "/dashboard/admin/claims/[uid]",
  "/dashboard/admin/moderation",
] as const;

const ADMIN_USER = {
  id: "admin-1",
  isPlatformAdmin: true,
} as NonNullable<App.Locals["dbUser"]>;

const REGULAR_USER = {
  id: "user-1",
  isPlatformAdmin: false,
} as NonNullable<App.Locals["dbUser"]>;

const ADMIN_LOCALS: App.Locals = {
  auth: { user: { id: "workos-admin" } } as App.Locals["auth"],
  dbUser: ADMIN_USER,
  personalOrg: null,
  transientAuthFailure: false,
};

const DENIED_LOCALS: { label: string; locals: App.Locals }[] = [
  {
    label: "anonymous",
    locals: {
      auth: { user: null },
      dbUser: null,
      personalOrg: null,
      transientAuthFailure: false,
    },
  },
  {
    label: "workos-only (not onboarded)",
    locals: {
      auth: { user: { id: "workos-1" } } as App.Locals["auth"],
      dbUser: null,
      personalOrg: null,
      transientAuthFailure: false,
    },
  },
  {
    label: "signed-in non-admin",
    locals: {
      auth: { user: { id: "workos-2" } } as App.Locals["auth"],
      dbUser: REGULAR_USER,
      personalOrg: null,
      transientAuthFailure: false,
    },
  },
];

const PG_INT4 = 23;
const PG_TEXT = 25;
const PG_TIMESTAMPTZ = 1184;

function neonJson(rows: unknown[][], fields: { name: string; dataTypeID: number }[]): Response {
  return new Response(
    JSON.stringify({
      fields,
      rows,
      rowCount: rows.length,
      command: "SELECT",
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** Matches SvelteKit's duplicate-header throw in `respond.js` (`setHeaders`). */
function createStrictSetHeaders(): {
  headers: Record<string, string>;
  setHeaders: (next: Record<string, string>) => void;
} {
  const headers: Record<string, string> = {};
  return {
    headers,
    setHeaders(next) {
      for (const [key, value] of Object.entries(next)) {
        const lower = key.toLowerCase();
        if (lower in headers) {
          throw new Error(`"${lower}" header is already set`);
        }
        headers[lower] = value;
      }
    },
  };
}

interface AdminServerInventory {
  layouts: string[];
  pages: string[];
  endpoints: string[];
}

function collectAdminServerInventory(dir: string): AdminServerInventory {
  const layouts: string[] = [];
  const pages: string[] = [];
  const endpoints: string[] = [];

  function walk(current: string): void {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name === "+layout.server.ts") {
        layouts.push(full);
      } else if (entry.name === "+page.server.ts") {
        pages.push(full);
      } else if (entry.name === "+server.ts") {
        endpoints.push(full);
      }
    }
  }

  walk(dir);
  return {
    layouts: layouts.sort(),
    pages: pages.sort(),
    endpoints: endpoints.sort(),
  };
}

describe("isAdminRouteId", () => {
  it("matches /dashboard/admin and its child routes only on segment boundaries", () => {
    for (const routeId of ADMIN_ROUTE_IDS) {
      expect(isAdminRouteId(routeId)).toBe(true);
    }
    expect(isAdminRouteId(null)).toBe(false);
    expect(isAdminRouteId("/dashboard")).toBe(false);
    expect(isAdminRouteId("/dashboard/[org]")).toBe(false);
    expect(isAdminRouteId("/dashboard/administrator")).toBe(false);
    expect(isAdminRouteId("/dashboard/admin-tools")).toBe(false);
    expect(isAdminRouteId("/[org=org]/[project]/[...path]")).toBe(false);
  });
});

describe("requirePlatformAdmin", () => {
  it("throws 404 for anonymous, non-onboarded, and non-admin callers", () => {
    for (const { locals } of DENIED_LOCALS) {
      let caught: unknown;
      try {
        requirePlatformAdmin(locals);
      } catch (err) {
        caught = err;
      }
      expect(isHttpError(caught, 404)).toBe(true);
      if (isHttpError(caught, 404)) {
        expect(caught.body.message).toBe("Not Found");
      }
    }
  });

  it("returns the database user for platform admins", () => {
    expect(requirePlatformAdmin(ADMIN_LOCALS)).toBe(ADMIN_USER);
  });
});

describe("adminGuardHandle", () => {
  it("short-circuits __data.json and non-GET/HEAD requests for denied callers without invoking resolve", async () => {
    const cases: { isDataRequest: boolean; method: string }[] = [
      { isDataRequest: true, method: "GET" },
      { isDataRequest: true, method: "HEAD" },
      { isDataRequest: false, method: "POST" },
      { isDataRequest: false, method: "PUT" },
      { isDataRequest: false, method: "PATCH" },
      { isDataRequest: false, method: "DELETE" },
      { isDataRequest: false, method: "OPTIONS" },
    ];

    for (const routeId of ADMIN_ROUTE_IDS) {
      for (const { locals } of DENIED_LOCALS) {
        for (const { isDataRequest, method } of cases) {
          let resolved = 0;
          const event = {
            request: new Request("https://docolin.com/dashboard/admin/claims", { method }),
            route: { id: routeId },
            isDataRequest,
            locals,
          };
          const response = await adminGuardHandle({
            event: event as never,
            resolve: () => {
              resolved += 1;
              return Promise.resolve(new Response("secret", { status: 200 }));
            },
          });

          expect(resolved).toBe(0);
          expect(response.status).toBe(404);
          expect(response.headers.get("cache-control")).toBe(ADMIN_CACHE_CONTROL);
        }
      }
    }
  });

  it("returns SvelteKit ActionResult JSON on denied enhanced form POSTs so use:enhance reports 404 instead of 500", async () => {
    for (const { locals } of DENIED_LOCALS) {
      let resolved = 0;
      const event = {
        request: new Request("https://docolin.com/dashboard/admin/moderation?/hide", {
          method: "POST",
          headers: {
            accept: "application/json",
            "x-sveltekit-action": "true",
          },
        }),
        route: { id: "/dashboard/admin/moderation" },
        isDataRequest: false,
        locals,
      };

      const response = await adminGuardHandle({
        event: event as never,
        resolve: () => {
          resolved += 1;
          return Promise.resolve(new Response("should not run", { status: 200 }));
        },
      });

      expect(resolved).toBe(0);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe(ADMIN_CACHE_CONTROL);
      expect(response.headers.get("content-type")).toContain("application/json");
      // Matches SvelteKit's `deserialize(await response.text())` in `$app/forms`.
      const parsed = JSON.parse(await response.text()) as Record<string, unknown>;
      expect(parsed).toEqual({
        type: "error",
        status: 404,
        error: { message: "Not Found" },
      });
    }
  });

  it("delegates denied HTML GET/HEAD requests to resolve so the localized 404 page renders with private, no-store", async () => {
    for (const method of ["GET", "HEAD"]) {
      let resolved = 0;
      const event = {
        request: new Request("https://docolin.com/de/dashboard/admin/claims", { method }),
        route: { id: "/dashboard/admin/claims" },
        isDataRequest: false,
        locals: DENIED_LOCALS[0].locals,
      };

      const response = await adminGuardHandle({
        event: event as never,
        resolve: () => {
          resolved += 1;
          return Promise.resolve(
            new Response("<html>localized 404</html>", {
              status: 404,
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
          );
        },
      });

      expect(resolved).toBe(1);
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe(ADMIN_CACHE_CONTROL);
      expect(await response.text()).toBe("<html>localized 404</html>");
    }
  });

  it("fails closed with 404 if a denied HTML GET unexpectedly resolves to a non-404 status", async () => {
    const event = {
      request: new Request("https://docolin.com/dashboard/admin/claims", { method: "GET" }),
      route: { id: "/dashboard/admin/claims" },
      isDataRequest: false,
      locals: DENIED_LOCALS[2].locals,
    };

    const response = await adminGuardHandle({
      event: event as never,
      resolve: () => Promise.resolve(new Response("leaked admin html", { status: 200 })),
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe(ADMIN_CACHE_CONTROL);
    expect(await response.text()).toBe("Not Found");
  });

  it("allows platform admins and forces private, no-store even if downstream sets a public cache header", async () => {
    let resolved = 0;
    const event = {
      request: new Request("https://docolin.com/dashboard/admin/claims", { method: "GET" }),
      route: { id: "/dashboard/admin/claims" },
      isDataRequest: true,
      locals: ADMIN_LOCALS,
    };
    const response = await adminGuardHandle({
      event: event as never,
      resolve: () => {
        resolved += 1;
        return Promise.resolve(
          new Response("ok", {
            status: 200,
            headers: { "cache-control": "public, max-age=300, s-maxage=3600" },
          }),
        );
      },
    });

    expect(resolved).toBe(1);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(ADMIN_CACHE_CONTROL);
  });

  it("passes non-admin routes through unchanged", async () => {
    const event = {
      request: new Request("https://docolin.com/dashboard", { method: "GET" }),
      route: { id: "/dashboard" },
      isDataRequest: false,
      locals: DENIED_LOCALS[0].locals,
    };
    const response = await adminGuardHandle({
      event: event as never,
      resolve: () =>
        Promise.resolve(
          new Response("shell", {
            status: 200,
            headers: { "cache-control": "public, max-age=0, s-maxage=3600" },
          }),
        ),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=3600");
  });

  it("preserves refreshed session cookies when authHandle wraps both __data.json and HTML 404 denials", async () => {
    const deps: AuthHandleDeps = {
      authService: {
        withAuth: () =>
          Promise.resolve({
            auth: { user: { id: "workos-2" } } as App.Locals["auth"],
            refreshedSessionData: "sealed-next",
          }),
        saveSession: () =>
          Promise.resolve({
            headers: {
              "Set-Cookie": "wos-session=sealed-next; Path=/; HttpOnly; Secure; SameSite=Lax",
            },
          }),
      },
      findUserByWorkosId: () => Promise.resolve({ user: REGULAR_USER, personalOrg: null }),
    };

    const authHandle = createAuthHandle(deps);

    for (const isDataRequest of [true, false]) {
      const event = {
        request: new Request("https://docolin.com/de/dashboard/admin/claims", { method: "GET" }),
        route: { id: "/dashboard/admin/claims" },
        isDataRequest,
        locals: {} as App.Locals,
      };

      const response = await authHandle({
        event: event as never,
        resolve: (innerEvent) =>
          adminGuardHandle({
            event: innerEvent,
            resolve: () => Promise.resolve(new Response("<html>404</html>", { status: 404 })),
          }),
      });

      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toBe(ADMIN_CACHE_CONTROL);
      expect(response.headers.getSetCookie().some((c) => c.startsWith("wos-session="))).toBe(true);
    }
  });
});

describe("admin route inventory defense-in-depth", () => {
  it("gates every admin load and action (and rejects untested +server.ts endpoints) before touching the DB", async () => {
    const adminDir = resolvePath(import.meta.dir, "../../routes/dashboard/admin");
    const inventory = collectAdminServerInventory(adminDir);
    expect(inventory.layouts.length).toBeGreaterThanOrEqual(1);
    expect(inventory.pages.length).toBeGreaterThanOrEqual(4);
    expect(inventory.endpoints).toEqual([]);

    let dbConnectionLookups = 0;
    let dbFetchCount = 0;
    let formDataCalls = 0;
    neonConfig.fetchFunction = () => {
      dbFetchCount += 1;
      return Promise.reject(new Error("unexpected DB query from unauthenticated admin route"));
    };

    const handle = createRequestDb(() => {
      dbConnectionLookups += 1;
      return "postgresql://user:pass@example.neon.tech/db";
    });

    try {
      for (const file of [...inventory.layouts, ...inventory.pages]) {
        const mod = (await import(pathToFileURL(file).href)) as {
          load?: (event: unknown) => unknown;
          actions?: Record<string, (event: unknown) => unknown>;
        };
        expect(typeof mod.load).toBe("function");

        for (const { label, locals } of DENIED_LOCALS) {
          const { setHeaders } = createStrictSetHeaders();
          let caught: unknown;
          try {
            await runWithDb(handle.db, () =>
              Promise.resolve(
                mod.load?.({
                  locals,
                  params: { uid: "test-uid" },
                  url: new URL("https://docolin.com/dashboard/admin/claims"),
                  setHeaders,
                }),
              ),
            );
          } catch (err) {
            caught = err;
          }
          expect(isHttpError(caught, 404), `${file} load did not reject ${label} with 404`).toBe(
            true,
          );
          if (isHttpError(caught, 404)) {
            expect(caught.body.message, `${file} load 404 message for ${label}`).toBe("Not Found");
          }

          if (mod.actions) {
            for (const [actionName, actionFn] of Object.entries(mod.actions)) {
              let actionCaught: unknown;
              let actionResult: unknown;
              try {
                actionResult = await runWithDb(handle.db, () =>
                  Promise.resolve(
                    actionFn({
                      locals,
                      params: { uid: "test-uid" },
                      request: {
                        formData: () => {
                          formDataCalls += 1;
                          throw new Error("unexpected formData() read before admin auth check");
                        },
                      },
                    }),
                  ),
                );
              } catch (err) {
                actionCaught = err;
              }
              const rejectedWith403 =
                actionCaught === undefined &&
                isActionFailure(actionResult) &&
                actionResult.status === 403;
              const rejectedWith404 = isHttpError(actionCaught, 404);
              expect(
                rejectedWith403 || rejectedWith404,
                `${file} action "${actionName}" did not reject ${label} with 403/404`,
              ).toBe(true);
            }
          }
        }
      }
    } finally {
      await handle.close();
    }

    expect(dbConnectionLookups).toBe(0);
    expect(dbFetchCount).toBe(0);
    expect(formDataCalls).toBe(0);
  });

  it("does not duplicate cache-control setHeaders across admin layout and child loads on the happy path", async () => {
    const adminDir = resolvePath(import.meta.dir, "../../routes/dashboard/admin");
    const inventory = collectAdminServerInventory(adminDir);
    const layoutMod = (await import(pathToFileURL(inventory.layouts[0]).href)) as {
      load: (event: unknown) => unknown;
    };

    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      let query = "";
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { query?: string };
        query = parsed.query ?? "";
      }
      // Detail query on claims/[uid] requires one row so all post-query lines run.
      if (query.includes('"claim_requests"."uid" = $1')) {
        return Promise.resolve(
          neonJson(
            [
              [
                "test-uid",
                "acme",
                "Acme",
                "Ownership proof",
                "pending",
                "2026-01-01T00:00:00.000Z",
                "alice",
                "Alice",
                "alice@example.com",
                null,
              ],
            ],
            [
              { name: "uid", dataTypeID: PG_TEXT },
              { name: "requested_slug", dataTypeID: PG_TEXT },
              { name: "requested_display_name", dataTypeID: PG_TEXT },
              { name: "details", dataTypeID: PG_TEXT },
              { name: "status", dataTypeID: PG_TEXT },
              { name: "created_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "handle", dataTypeID: PG_TEXT },
              { name: "display_name", dataTypeID: PG_TEXT },
              { name: "email", dataTypeID: PG_TEXT },
              { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
            ],
          ),
        );
      }
      if (query.includes("count(")) {
        return Promise.resolve(neonJson([[0]], [{ name: "c", dataTypeID: PG_INT4 }]));
      }
      return Promise.resolve(neonJson([], []));
    };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");

    try {
      for (const pageFile of inventory.pages) {
        const pageMod = (await import(pathToFileURL(pageFile).href)) as {
          load: (event: unknown) => unknown;
        };
        const { headers, setHeaders } = createStrictSetHeaders();

        await runWithDb(handle.db, async () => {
          await layoutMod.load({
            locals: ADMIN_LOCALS,
            params: { uid: "test-uid" },
            url: new URL("https://docolin.com/dashboard/admin/claims/test-uid"),
            setHeaders,
          });
          await pageMod.load({
            locals: ADMIN_LOCALS,
            params: { uid: "test-uid" },
            url: new URL("https://docolin.com/dashboard/admin/claims/test-uid"),
            setHeaders,
          });
        });

        expect(headers["cache-control"], `${pageFile} cache-control`).toBe(ADMIN_CACHE_CONTROL);
      }
    } finally {
      await handle.close();
    }
  });

  it("wires adminGuardHandle after authHandle in src/hooks.server.ts", () => {
    const hooksSource = readFileSync(resolvePath(import.meta.dir, "../../hooks.server.ts"), "utf8");
    const seqStart = hooksSource.indexOf("sequence(");
    expect(seqStart).toBeGreaterThan(-1);
    const seqSlice = hooksSource.slice(seqStart);
    const authIdx = seqSlice.indexOf("authHandle");
    const adminIdx = seqSlice.indexOf("adminGuardHandle");
    expect(authIdx).toBeGreaterThan(-1);
    expect(adminIdx).toBeGreaterThan(authIdx);
  });
});
