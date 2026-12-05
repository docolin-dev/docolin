import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { isSessionlessPublicGet, SESSIONLESS_PUBLIC_GET_ROUTES } from "./public-routes";

describe("isSessionlessPublicGet", () => {
  it("allows GET and HEAD on public reader-independent routes", () => {
    for (const routeId of [
      "/",
      "/browse",
      "/api/search",
      "/api/doco-preview",
      "/api/versions/[versionId]/pango-score",
      "/api/discussions/edits/[kind]/[id]",
      "/[org=org]",
      "/[org=org]/[project]/[...path]",
      "/[org=org]/[project]/[...path]/discussions",
      "/[org=org]/[project]/[...path]/discussions/[ref]",
      "/[root=kind]/[...rest]",
      "/raw/[org]/[project]/[...path]",
    ]) {
      expect(isSessionlessPublicGet("GET", routeId)).toBe(true);
      expect(isSessionlessPublicGet("HEAD", routeId)).toBe(true);
    }
  });

  it("never skips auth for mutating HTTP methods on public routes", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(isSessionlessPublicGet(method, "/[org=org]/[project]/[...path]")).toBe(false);
      expect(
        isSessionlessPublicGet(method, "/[org=org]/[project]/[...path]/discussions/[ref]"),
      ).toBe(false);
    }
  });

  it("never skips auth for authenticated, API session, or unknown routes", () => {
    for (const routeId of [
      null,
      "/api/session",
      "/api/dashboard/me",
      "/api/docos/[docoId]/capabilities",
      "/dashboard",
      "/dashboard/account",
      "/dashboard/admin",
      "/onboarding",
      "/verify/[token]",
      "/signin",
      "/signout",
      "/callback",
    ]) {
      expect(isSessionlessPublicGet("GET", routeId)).toBe(false);
    }
    // Sanity check: no dashboard or auth route accidentally added to the set,
    // and every allowlisted route ID maps to an existing SvelteKit route dir.
    const routesRoot = join(import.meta.dir, "..", "..", "routes");
    for (const routeId of SESSIONLESS_PUBLIC_GET_ROUTES) {
      expect(routeId.startsWith("/dashboard")).toBe(false);
      expect(routeId.startsWith("/onboarding")).toBe(false);
      expect(routeId.startsWith("/verify")).toBe(false);
      expect(routeId).not.toBe("/api/session");
      const dir = routeId === "/" ? routesRoot : join(routesRoot, routeId.slice(1));
      expect(existsSync(dir)).toBe(true);
    }
  });
});
