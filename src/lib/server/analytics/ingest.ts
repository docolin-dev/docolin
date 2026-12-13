import { timingSafeEqual } from "node:crypto";
import { env } from "$env/dynamic/private";
import type { Handle, RequestEvent } from "@sveltejs/kit";
import { z } from "zod";
import { signAnalyticsToken } from "../analytics-token";
import { browserBatch, mcpBatch, type McpEvent } from "./events";
import { connectingNetwork } from "./network-prefix";
import { readCappedBody } from "./body";
import { bounded } from "./db";
import type { Rpc } from "./types";

const sentinel = z.strictObject({
  canary: z.literal(true),
  slotDay: z.iso.date(),
  slotIndex: z.int().min(0).max(95),
  probePayload: z.strictObject({ type: z.literal("view") }),
});
function paired(event: RequestEvent): boolean {
  return (
    new URL(event.request.url).origin === env.CANONICAL_ANALYTICS_ORIGIN &&
    !!env.ANALYTICS_DO_INSTANCE &&
    env.ANALYTICS_INGEST_ENABLED === "true"
  );
}
function instance(event: RequestEvent): Rpc {
  const ns = event.platform?.env.ANALYTICS_ACCUMULATOR,
    name = env.ANALYTICS_DO_INSTANCE;
  if (!ns || !name) throw Error("binding unavailable");
  return ns.get(ns.idFromName(name), {
    locationHint: "weur",
  }) as unknown as Rpc;
}
function network(event: RequestEvent): string | null {
  try {
    return event.getClientAddress()
      ? connectingNetwork(event.request.headers, env.ANALYTICS_PSEUDO_IPV4_OVERWRITE === "true")
      : null;
  } catch {
    return null;
  }
}
export function collectMcp(event: RequestEvent, started: number, events: McpEvent[]): void {
  if (!events.length || !paired(event) || !event.platform?.context || Date.now() >= started + 19000)
    return;
  const deadline = Math.min(started + 20000, Date.now() + 5000);
  event.platform.context.waitUntil(
    bounded(deadline, () =>
      instance(event).fold({
        ...mcpBatch(events, network(event)),
        rpcExpiresAtMs: deadline,
      }),
    ).catch(() => {
      console.warn("mcp_fold_unavailable");
    }),
  );
}
const headers = { "cache-control": "private, no-store" };
const drop = (status = 204): Response =>
  new Response(null, { status, headers: status === 405 ? { ...headers, allow: "POST" } : headers });
const reply = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { ...headers, "X-Docolin-Canary": "1" } });
const fail = (code: string, generationId: string | null = null): Response =>
  reply({ ok: false, code, generationId }, code === "probe_payload_invalid" ? 422 : 503);
// Reject localized and nested variants even when Kit did not match the route.
function isBeaconPath(path: string): boolean {
  const localized =
    path[3] === "/" && path[1] >= "a" && path[1] <= "z" && path[2] >= "a" && path[2] <= "z";
  const bare = localized ? path.slice(3) : path;
  return bare === "/api/e" || bare.startsWith("/api/e/");
}

export const analyticsBeaconHandle: Handle = async ({ event, resolve }) => {
  const rpcExpiresAtMs = Date.now() + 5000;
  const { request } = event,
    raw = new URL(request.url);
  if (event.route.id !== "/api/e" && event.url.pathname !== "/api/e" && !isBeaconPath(raw.pathname))
    return resolve(event);
  if (
    event.isDataRequest ||
    event.isRemoteRequest ||
    event.isSubRequest ||
    raw.pathname !== "/api/e" ||
    raw.search
  )
    return drop(404);
  if (request.method !== "POST") return drop(405);
  const h = request.headers;
  if (
    raw.origin !== env.CANONICAL_ANALYTICS_ORIGIN ||
    h.get("origin") !== raw.origin ||
    (h.has("sec-fetch-site") && h.get("sec-fetch-site") !== "same-origin") ||
    h.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "text/plain"
  )
    return drop();
  const secret = env.ANALYTICS_CANARY_SECRET;
  const auth = Buffer.from(h.get("authorization") ?? ""),
    expected = Buffer.from("Bearer " + (secret ?? ""));
  const probe = !!secret && auth.length === expected.length && timingSafeEqual(auth, expected);
  if (!paired(event)) return probe ? fail("disabled") : drop();
  if (!env.ANALYTICS_TOKEN_SECRET) return probe ? fail("token_secret_unconfigured") : drop();
  try {
    const payload = await bounded(rpcExpiresAtMs, () => readCappedBody(request, 8192));
    const data: unknown =
      "body" in payload
        ? await Promise.resolve()
            .then(() => JSON.parse(payload.body) as unknown)
            .catch(() => null)
        : null;
    if (probe) {
      const parsed = sentinel.safeParse(data);
      const id = "00000000-0000-4000-8000-000000000001";
      if (
        !parsed.success ||
        !browserBatch(
          [{ ...parsed.data.probePayload, token: signAnalyticsToken(id, id, id, env) }],
          env,
          null,
        )
      )
        return fail("probe_payload_invalid");
      const { slotDay, slotIndex } = parsed.data;
      const res = await bounded(rpcExpiresAtMs, () =>
        instance(event).fold({ canarySlot: { slotDay, slotIndex }, rpcExpiresAtMs }),
      );
      if (res.status === "do_not_activated") return fail(res.status, res.generationId);
      if (
        res.status === "rpc_expired" ||
        res.status === "generation_mismatch" ||
        res.status === "key_changed"
      )
        return fail("do_error");
      return reply({ ok: true, status: res.status, generationId: res.generationId });
    }
    const batch = browserBatch(data, env, network(event));
    if (batch)
      await bounded(rpcExpiresAtMs, () => instance(event).fold({ ...batch, rpcExpiresAtMs }));
  } catch {
    if (probe) return fail("do_error");
  }
  return drop();
};
