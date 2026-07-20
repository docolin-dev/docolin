import type { AnalyticsEngineDataset, ExecutionContext } from "@cloudflare/workers-types";
import {
  beaconBatchDataPoints,
  beaconResponse,
  MAX_BEACON_BYTES,
  MAX_NAVIGATION_BYTES,
  readBeaconBody,
  readCappedBody,
} from "../../src/lib/analytics/beacon";
import {
  buildEventDataPoint,
  buildUniqueDataPoint,
  DATASET_UNIQUES,
  writeDataPointSafely,
  type AnalyticsDataPoint,
} from "../../src/lib/analytics/events";
import { analyticsEpoch, epochSecretName } from "../../src/lib/analytics/epoch";
import {
  BEACON_NAVIGATION_PATH,
  BEACON_PATH,
  DOCO_META_HEADER,
  parseDocoMeta,
} from "../../src/lib/analytics/meta";
import { hasMatchingOrigin } from "../../src/lib/analytics/origin";
import { classifyUserAgent, isHumanClass } from "../../src/lib/analytics/ua";
import {
  docoVersionVisitorRegister,
  docoVisitorRegister,
  projectVisitorRegister,
  siteVisitorRegister,
} from "../../src/lib/analytics/visitor";
import { hostOf, localeBucket } from "../../src/lib/analytics/buckets";

interface Env {
  SSR_ORIGIN: string;
  EVENTS: AnalyticsEngineDataset;
  UNIQUES: AnalyticsEngineDataset;
  [name: string]: string | AnalyticsEngineDataset | undefined;
}

type RequestWithCf = Request & { cf?: { country?: string } };

function writePoint(env: Env, point: AnalyticsDataPoint): void {
  writeDataPointSafely(point.dataset === DATASET_UNIQUES ? env.UNIQUES : env.EVENTS, point);
}

async function handleBeacon(request: Request, env: Env): Promise<Response> {
  if (!hasMatchingOrigin(request)) return beaconResponse(403);
  const read = await readBeaconBody(request, MAX_BEACON_BYTES);
  if ("status" in read) return beaconResponse(read.status);

  // Buckets that need checking against something (a tab label, a kind path) are judged by the
  // rollup, which every observation reaches whichever endpoint wrote it. Doing it here as well
  // would only catch the subset that happens to pass through this Worker.
  for (const point of beaconBatchDataPoints(read.payload)) {
    writePoint(env, point);
  }
  return beaconResponse();
}

/**
 * Writes the four unique-reader registers for one human page view: site-wide, and (when the
 * response identified a doco) its project, the doco, and the version served. Each scope hashes
 * under its own domain, so the four registers cannot be correlated with each other.
 *
 * The site register is written even for a page that names no doco, which is why the doco-scoped
 * three are computed separately rather than in one batch.
 */
async function writeVisitorRegisters(
  env: Env,
  address: string,
  uaClass: string,
  doco: { docoId: string; projectId: string; versionId: string } | null,
): Promise<void> {
  const epoch = analyticsEpoch(new Date());
  const secret = annualSecret(env, epoch);

  const siteRegister = await siteVisitorRegister(secret, { epoch, address, uaClass });
  if (siteRegister !== null) writePoint(env, buildUniqueDataPoint("site", "", siteRegister));
  if (doco === null) return;

  const { docoId, projectId, versionId } = doco;
  const [projectRegister, docoRegister, versionRegister] = await Promise.all([
    projectVisitorRegister(secret, { epoch, address, uaClass, projectId }),
    docoVisitorRegister(secret, { epoch, address, uaClass, docoId }),
    docoVersionVisitorRegister(secret, { epoch, address, uaClass, docoId, versionId }),
  ]);
  if (projectRegister !== null) {
    writePoint(env, buildUniqueDataPoint("project", projectId, projectRegister));
  }
  if (docoRegister !== null) {
    writePoint(env, buildUniqueDataPoint("doco", docoId, docoRegister));
  }
  if (versionRegister !== null) {
    writePoint(env, buildUniqueDataPoint("doco_version", docoId, versionRegister, versionId));
  }
}

async function recordPageView(
  request: RequestWithCf,
  env: Env,
  meta: NonNullable<ReturnType<typeof parseDocoMeta>>,
): Promise<void> {
  const { uaClass, botFamily } = classifyUserAgent(request.headers.get("user-agent"));
  writePoint(
    env,
    buildEventDataPoint("page_request", {
      docoId: meta.docoId,
      projectId: meta.projectId,
      uaClass,
      botFamily,
      versionId: meta.versionId,
    }),
  );

  const country = request.cf?.country ?? "";
  if (country.length > 0) {
    writePoint(
      env,
      buildEventDataPoint("page_geo", {
        projectId: meta.projectId,
        country,
        locale: localeBucket(meta.locale),
      }),
    );
  }

  if (!isHumanClass(uaClass)) return;
  await writeVisitorRegisters(env, request.headers.get("cf-connecting-ip") ?? "", uaClass, meta);
}

async function handleNavigation(request: RequestWithCf, env: Env): Promise<Response> {
  if (!hasMatchingOrigin(request)) return beaconResponse(403);
  const read = await readCappedBody(request, MAX_NAVIGATION_BYTES);
  if ("status" in read) return beaconResponse(read.status);
  const meta = parseDocoMeta(read.body);
  if (meta === null) return beaconResponse(400);

  try {
    await recordPageView(request, env, meta);
  } catch {
    // Analytics Engine and hashing are best-effort. Navigation must remain
    // successful even if an analytics dependency is temporarily unavailable.
  }
  return beaconResponse();
}

function annualSecret(env: Env, epoch: string): string | undefined {
  const value = env[epochSecretName(epoch)];
  return typeof value === "string" ? value : undefined;
}

async function recordResponse(request: RequestWithCf, response: Response, env: Env): Promise<void> {
  if (request.method !== "GET" || !response.ok) return;
  const url = new URL(request.url);
  if (url.pathname.endsWith("/__data.json")) return;

  const contentType = response.headers.get("content-type") ?? "";
  const isHtml = contentType.toLowerCase().startsWith("text/html");
  const isRaw = url.pathname.startsWith("/raw/");
  // The Worker also sees assets and JSON APIs. They are requests, but they are
  // not page reads and must not inflate either page counts or site uniques.
  if (!isHtml && !isRaw) return;

  const meta = parseDocoMeta(response.headers.get(DOCO_META_HEADER));
  const { uaClass, botFamily } = classifyUserAgent(request.headers.get("user-agent"));
  const docoId = meta?.docoId ?? "";
  const projectId = meta?.projectId ?? "";
  const versionId = meta?.versionId ?? "";
  writePoint(
    env,
    isRaw
      ? buildEventDataPoint("raw_fetch", { docoId, projectId, uaClass, botFamily })
      : buildEventDataPoint("page_request", {
          docoId,
          projectId,
          uaClass,
          botFamily,
          versionId,
        }),
  );

  if (meta !== null) {
    const country = request.cf?.country ?? "";
    if (country.length > 0) {
      writePoint(
        env,
        buildEventDataPoint("page_geo", {
          projectId,
          country,
          locale: localeBucket(meta.locale),
        }),
      );
    }
    const referrerHost = hostOf(request.headers.get("referer") ?? "");
    if (referrerHost.length > 0) {
      writePoint(env, buildEventDataPoint("referrer", { docoId, host: referrerHost }));
    }
  }

  if (!isHumanClass(uaClass)) return;
  await writeVisitorRegisters(
    env,
    request.headers.get("cf-connecting-ip") ?? "",
    uaClass,
    meta === null ? null : { docoId, projectId, versionId },
  );
}

export function buildUpstreamRequest(request: Request, upstreamOrigin: string): Request {
  const requestUrl = new URL(request.url);
  const upstreamUrl = new URL(upstreamOrigin);
  upstreamUrl.pathname = requestUrl.pathname;
  upstreamUrl.search = requestUrl.search;
  const upstreamRequest = new Request(new Request(upstreamUrl, request), { redirect: "manual" });

  // SvelteKit's CSRF check compares Origin with the request URL. A same-origin
  // browser POST arrives for the public hostname but is intentionally fetched
  // through the SSR hostname, so translate only that exact trusted origin.
  if (request.headers.get("origin") === requestUrl.origin) {
    upstreamRequest.headers.set("origin", upstreamUrl.origin);
  }
  return upstreamRequest;
}

export function rewriteUpstreamLocation(
  response: Response,
  publicOrigin: string,
  upstreamOrigin: string,
): Response {
  const location = response.headers.get("location");
  if (location === null || !URL.canParse(location)) return response;

  const target = new URL(location);
  if (target.origin !== new URL(upstreamOrigin).origin) return response;

  const rewritten = new Response(response.body, response);
  const publicTarget = new URL(publicOrigin);
  publicTarget.pathname = target.pathname;
  publicTarget.search = target.search;
  publicTarget.hash = target.hash;
  rewritten.headers.set("location", publicTarget.toString());
  return rewritten;
}

async function proxy(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const upstreamRequest = buildUpstreamRequest(request, env.SSR_ORIGIN);
  const upstreamResponse = await fetch(upstreamRequest, { cf: { cacheEverything: true } });
  const response = rewriteUpstreamLocation(
    upstreamResponse,
    new URL(request.url).origin,
    env.SSR_ORIGIN,
  );
  ctx.waitUntil(recordResponse(request as RequestWithCf, response, env));
  return response;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === BEACON_PATH) {
      return handleBeacon(request, env);
    }
    if (request.method === "POST" && url.pathname === BEACON_NAVIGATION_PATH) {
      return handleNavigation(request as RequestWithCf, env);
    }
    return proxy(request, env, ctx);
  },
};
