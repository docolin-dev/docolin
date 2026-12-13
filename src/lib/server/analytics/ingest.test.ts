import { test, expect, mock } from "bun:test";
import type { RequestEvent } from "@sveltejs/kit";
import { signAnalyticsToken } from "../analytics-token";

test("first hook bypasses auth and database and never reveals public token validity", async () => {
  const origin = "https://test.invalid";
  const env = {
    CANONICAL_ANALYTICS_ORIGIN: origin,
    ANALYTICS_DO_INSTANCE: "dev",
    ANALYTICS_CANARY_SECRET: "only-probe",
    ANALYTICS_TOKEN_SECRET: "test",
    ANALYTICS_INGEST_ENABLED: "true",
  };
  void mock.module("$env/dynamic/private", () => ({ env }));
  const { analyticsBeaconHandle } = await import("./ingest");
  const fold = mock(() => Promise.resolve({ status: "recovery_held", generationId: null }));
  const resolve = mock(() => Promise.resolve(new Response("unexpected", { status: 500 })));
  const ns = { get: () => ({ fold }), idFromName: () => "dev" };
  const token = signAnalyticsToken(
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    env,
  );
  const body = JSON.stringify([{ type: "view", token }]);
  async function submit(
    url = "/api/e",
    text = body,
    headers: Record<string, string> = {},
    method = "POST",
  ): Promise<Response> {
    const request = new Request(origin + url, {
      method,
      headers: { origin, "content-type": "text/plain;charset=UTF-8", ...headers },
      body: method === "POST" ? text : null,
    });
    const event = {
      url: new URL(request.url),
      request,
      route: { id: "/api/e" },
      platform: { env: { ANALYTICS_ACCUMULATOR: ns } },
      getClientAddress: () => null,
    } as unknown as RequestEvent;
    const res = await analyticsBeaconHandle({ event, resolve });
    expect(res.headers.has("set-cookie")).toBe(false);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    return res;
  }
  for (const url of ["/de/api/e", "/api/e?a=1", "/api/e/__data.json"])
    expect((await submit(url)).status).toBe(404);
  expect((await submit("/api/e", "", {}, "GET")).status).toBe(405);
  const invalidHeaders: Record<string, string>[] = [
    { origin: "https://elsewhere.invalid" },
    { "sec-fetch-site": "cross-site" },
    { "content-type": "text/plainx" },
  ];
  for (const headers of invalidHeaders)
    expect((await submit("/api/e", body, headers)).status).toBe(204);
  for (const bad of [
    "[]",
    "broken",
    body + " ".repeat(8192),
    JSON.stringify([{ type: "view", token: "bad" }]),
  ])
    expect((await submit("/api/e", bad)).status).toBe(204);
  expect(fold).not.toHaveBeenCalled();
  expect((await submit()).status).toBe(204);
  expect(fold).toHaveBeenCalledTimes(1);
  const auth = { authorization: "Bearer only-probe" };
  const probe = JSON.stringify({
    canary: true,
    slotDay: "2026-06-21",
    slotIndex: 1,
    probePayload: { type: "view" },
  });
  expect((await submit("/api/e", "{}", auth)).status).toBe(422);
  const ok = await submit("/api/e", probe, auth);
  expect(ok.headers.get("X-Docolin-Canary")).toBe("1");
  expect(await ok.json()).toEqual({ ok: true, status: "recovery_held", generationId: null });
  env.ANALYTICS_INGEST_ENABLED = "false";
  expect((await submit("/api/e", probe, auth)).status).toBe(503);
  expect(resolve).not.toHaveBeenCalled();
});

test("unmatched beacon aliases are rejected without intercepting neighboring routes", async () => {
  const { analyticsBeaconHandle } = await import("./ingest");
  const resolve = mock(() => Promise.resolve(new Response("normal route")));
  async function route(path: string): Promise<number> {
    const url = new URL(path, "https://test.invalid");
    const event = {
      url,
      request: new Request(url),
      route: { id: null },
    } as unknown as RequestEvent;
    return (await analyticsBeaconHandle({ event, resolve })).status;
  }
  for (const path of ["/de/api/e", "/zz/api/e/", "/api/e/archive"])
    expect(await route(path)).toBe(404);
  expect(resolve).not.toHaveBeenCalled();
  for (const path of ["/de/api/extra", "/api/events", "/DE/api/e", "/abc/api/e", "/en/api/e.html"])
    expect(await route(path)).toBe(200);
});
