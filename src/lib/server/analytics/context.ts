import { timingSafeEqual } from "node:crypto";
import { env } from "$env/dynamic/private";
import type { RequestEvent } from "@sveltejs/kit";

import { assertAnalyticsDbTarget } from "./db-target";
import { bounded, Timeout } from "./db";

import { Failure, type Rpc, type Context } from "./types";
function matches(a: string, b: string): boolean {
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function endpoint<T>(
  parse: (request: Request) => Promise<T>,
  run: (context: Context, input: T, event: RequestEvent) => Promise<unknown>,
): (event: RequestEvent) => Promise<Response> {
  return async (event) => {
    const started = Date.now();
    const respond = (body: unknown, status = 200): Response =>
      Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
    try {
      const { request, platform } = event;
      if (
        !env.CANONICAL_ANALYTICS_ORIGIN ||
        new URL(request.url).origin !== env.CANONICAL_ANALYTICS_ORIGIN
      )
        throw new Failure("wrong_origin", 404);
      if (
        !env.CRON_SECRET ||
        !matches(request.headers.get("authorization") ?? "", "Bearer " + env.CRON_SECRET)
      )
        throw new Failure("unauthorized", 401);
      const ns = platform?.env.ANALYTICS_ACCUMULATOR,
        name = env.ANALYTICS_DO_INSTANCE,
        targetId = env.ANALYTICS_DB_TARGET_ID;
      const expected = request.headers.get("X-Expected-Db-Target-Id");
      if (
        !name ||
        !ns ||
        !targetId ||
        !env.DATABASE_URL ||
        (expected !== null && !matches(expected, targetId))
      )
        throw new Failure("unavailable", 503);
      const input = await parse(request);
      const target = await assertAnalyticsDbTarget(env.DATABASE_URL, targetId);
      const id = ns.idFromName(name);
      const rpc = ns.get(id, { locationHint: "weur" }) as unknown as Rpc;
      return respond(
        await run(
          {
            target: { ...target, targetId },
            id: id.toString(),
            rpc,
            started,
            pin: target.objectId,
          },
          input,
          event,
        ),
      );
    } catch (error) {
      if (error instanceof Failure)
        return respond({ code: error.code, retryable: error.status === 503 }, error.status);
      return respond(
        { code: error instanceof Timeout ? "rpc_timeout" : "unavailable", retryable: true },
        503,
      );
    }
  };
}
export const health = endpoint(
  () => Promise.resolve(),
  async ({ rpc, pin, id, started, target }, _, event) => {
    const status = await bounded(started + 10000, () => rpc.getStatus());
    const versionId = event.platform?.env.CF_VERSION_METADATA?.id;
    if (status.doObjectIdHex !== id || !versionId) throw new Failure("unavailable", 503);
    return {
      ...status,
      versionId,
      dbTargetOk: true,
      activeGenerationMatches:
        !!status.generationId &&
        !!status.ingestStartDay &&
        status.generationId === target.activeGeneration &&
        status.ingestStartDay === target.generationStartDay,
      ingestEnabled: env.ANALYTICS_INGEST_ENABLED === "true",
      doObjectIdPinned: pin === null ? null : pin === id,
    };
  },
);
