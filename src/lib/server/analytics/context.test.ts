import { test, expect, mock, spyOn } from "bun:test";
import type { RequestEvent } from "@sveltejs/kit";
import { parseDeployArgs, verifyDeployment } from "../../../../scripts/analytics-deployment";
import * as targets from "./db-target";

test("health checks origin, authorization and target before reporting live activation continuity", async () => {
  const origin = "https://app.invalid",
    pin = "b".repeat(64);
  const env = {
    CANONICAL_ANALYTICS_ORIGIN: origin,
    CRON_SECRET: "test-only",
    ANALYTICS_DO_INSTANCE: "test",
    ANALYTICS_DB_TARGET_ID: "test",
    DATABASE_URL: "postgresql://test@offline.invalid/test",
  };
  void mock.module("$env/dynamic/private", () => ({ env }));
  const { health } = await import("./context");
  const verify = spyOn(targets, "assertAnalyticsDbTarget").mockResolvedValue({
    databaseName: "test",
    canonicalEndpointHost: "offline.invalid",
    effectivePort: "5432",
    verifiedDatabaseUrl: env.DATABASE_URL,
    objectId: pin,
    activeGeneration: "g1",
    generationStartDay: "2026-01-01",
  });
  let live: { generationId: string | null; ingestStartDay: string | null } = {
    generationId: "g1",
    ingestStartDay: "2026-01-01",
  };
  const status = mock(() =>
    Promise.resolve({
      doObjectIdHex: pin,
      initializedAt: "2025-12-31T00:00:00Z",
      doEnvFenceOpId: null,
      recoveryHoldOpId: null,
      ...live,
    }),
  );
  const call = (host = origin, auth = "Bearer test-only", expected = "test"): Promise<Response> =>
    health({
      request: new Request(host + "/api/cron/analytics-health", {
        headers: { authorization: auth, "X-Expected-Db-Target-Id": expected },
      }),
      platform: {
        env: {
          CF_VERSION_METADATA: { id: "version" },
          ANALYTICS_ACCUMULATOR: { idFromName: () => pin, get: () => ({ getStatus: status }) },
        },
      },
    } as unknown as RequestEvent);
  try {
    expect((await call("https://other.invalid")).status).toBe(404);
    expect((await call(origin, "")).status).toBe(401);
    expect((await call(origin, undefined, "other")).status).toBe(503);
    expect(verify).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    const response = await call();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({
      activeGenerationMatches: true,
      doObjectIdPinned: true,
    });
    await probeDeployment(call, status);
    for (live of [
      { generationId: null, ingestStartDay: null },
      { generationId: "g2", ingestStartDay: "2026-01-01" },
      { generationId: "g1", ingestStartDay: "2026-01-02" },
    ])
      expect(await (await call()).json()).toMatchObject({
        activeGenerationMatches: false,
        doObjectIdPinned: true,
      });
  } finally {
    verify.mockRestore();
    void mock.module("$env/dynamic/private", () => ({ env: {} }));
  }
});

async function probeDeployment(
  call: (host: string, auth: string, expected: string) => Promise<Response>,
  status: () => Promise<object>,
): Promise<void> {
  // Exercise the verifier through the real app handler, with all outbound
  // requests intercepted locally and a synthetic Cloudflare control plane.
  const settings = parseDeployArgs([
    "--expect-target=test",
    "--expect-docolin-version=version",
    "--expect-cron-version=cron",
    "--expect-activated=true",
  ]);
  const account = "a".repeat(32);
  const cron = "https://docolin-cron.test.workers.dev";
  const vars: Record<string, string> = {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_API_TOKEN: "offline",
    ANALYTICS_CRON_HEALTH_URL: cron,
    CRON_SECRET: "test-only",
  };
  const prior = Object.keys(vars).map((key) => [key, process.env[key]] as const);
  let mismatch = false;
  const stub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    expect(request.redirect).toBe("error");
    const url = new URL(request.url);
    const auth = request.headers.get("authorization") ?? "";
    if (url.origin === "https://docolin.com" && url.pathname === "/api/cron/analytics-health")
      return call(
        "https://app.invalid",
        auth,
        request.headers.get("X-Expected-Db-Target-Id") ?? "",
      );
    if (request.url === cron + "/health/analytics-do") {
      expect(auth).toBe("Bearer test-only");
      return Response.json(
        { ...(await status()), versionId: "cron", cronEnabled: false },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    expect(auth).toBe("Bearer offline");
    expect(
      request.url.startsWith(
        "https://api.cloudflare.com/client/v4/accounts/" + account + "/workers/",
      ),
    ).toBe(true);
    const result = (value: unknown): Response => Response.json({ success: true, result: value });
    if (url.pathname.endsWith("/subdomain")) return result({ subdomain: "test" });
    const isCron = url.pathname.includes("/docolin-cron/");
    const id = isCron ? "cron" : "version";
    if (url.pathname.endsWith("/deployments"))
      return result({ deployments: [{ versions: [{ version_id: id, percentage: 100 }] }] });
    expect(url.pathname.endsWith("/versions/" + id)).toBe(true);
    return result({
      id,
      resources: {
        bindings: [
          {
            name: "ANALYTICS_ACCUMULATOR",
            type: "durable_object_namespace",
            class_name: "AnalyticsAccumulator",
            script_name: "docolin-cron",
            namespace_id: mismatch && !isCron ? "different" : "shared",
          },
        ],
      },
    });
  };
  const network = spyOn(globalThis, "fetch").mockImplementation(stub as typeof fetch);
  try {
    Object.assign(process.env, vars);
    await verifyDeployment(settings);
    expect(network).toHaveBeenCalledTimes(7);
    mismatch = true;
    expect(await verifyDeployment(settings).catch((error: unknown) => error)).toMatchObject({
      message: "Namespace mismatch",
    });
    expect(network).toHaveBeenCalledTimes(11);
    mismatch = false;
    expect(
      await verifyDeployment({ ...settings, "expect-cron-version": "stale" }).catch(
        (error: unknown) => error,
      ),
    ).toMatchObject({ message: "Expected one serving version" });
  } finally {
    network.mockRestore();
    for (const [key, value] of prior) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  }
}
