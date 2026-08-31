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
  navigationDataPoints,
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
import { visitorRegister } from "../../src/lib/analytics/visitor";
import { hostOf } from "../../src/lib/analytics/buckets";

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
 * under its own domain, so nothing stored relates one register to another.
 *
 * The site register is written even for a page that names no doco, which is why the doco-scoped
 * three are computed separately rather than in one batch.
 */
async function writeVisitorRegisters(
  env: Env,
  request: Request,
  uaClass: string,
  doco: { docoId: string; projectId: string; versionId: string } | null,
): Promise<void> {
  // Which requests earn a register is decided here, once, because both entry points ask and a
  // rule applied to one of them would count the same reader differently depending on whether
  // they loaded a page or navigated inside one. A crawler earns none: a unique count is the gate
  // that opens a subject's breakdowns, so a bot fleet clearing it would publish a quiet doco's
  // referrers and countries, into the export as well as the page.
  if (!isHumanClass(uaClass)) return;
  const address = request.headers.get("cf-connecting-ip") ?? "";
  const epoch = analyticsEpoch(new Date());
  const secret = annualSecret(env, epoch);

  const siteRegister = await visitorRegister(secret, "site", { epoch, address, uaClass });
  if (siteRegister !== null) writePoint(env, buildUniqueDataPoint("site", "", siteRegister));
  if (doco === null) return;

  const { docoId, projectId, versionId } = doco;
  const [projectRegister, docoRegister, versionRegister] = await Promise.all([
    visitorRegister(secret, "project", { epoch, address, uaClass, projectId }),
    visitorRegister(secret, "doco", { epoch, address, uaClass, docoId }),
    visitorRegister(secret, "doco-version", { epoch, address, uaClass, docoId, versionId }),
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
  const ua = classifyUserAgent(request.headers.get("user-agent"));
  for (const point of navigationDataPoints(meta, ua, request.cf?.country ?? "")) {
    writePoint(env, point);
  }

  await writeVisitorRegisters(env, request, ua.uaClass, meta);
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

// Once per isolate, so a missing secret says so at the moment it stops counting readers rather
// than once per request.
let warnedMissingSecret = false;

function annualSecret(env: Env, epoch: string): string | undefined {
  const value = env[epochSecretName(epoch)];
  if (typeof value === "string") return value;
  // The only other evidence is the rollup's "reads but no readers" alarm, which cannot fire until
  // the next day's rollup runs. Registers are never stored, so a day that goes unwritten here
  // cannot be recovered from anything: this line is the only chance to act while it still matters.
  if (!warnedMissingSecret) {
    warnedMissingSecret = true;
    console.error(
      `${epochSecretName(epoch)} is not provisioned on this Worker. No unique reader is being counted, and these days cannot be recovered later.`,
    );
  }
  return undefined;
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
  const ua = classifyUserAgent(request.headers.get("user-agent"));
  const docoId = meta?.docoId ?? "";
  const projectId = meta?.projectId ?? "";
  const versionId = meta?.versionId ?? "";

  // A raw fetch is a different act by a different kind of client, so it reports one event and
  // nothing else: no country, no referrer, and no unique-reader register.
  //
  // The route exists for the MCP fetch tool and for direct curl and agent access, and it is also
  // what the viewer's own "copy markdown" hits, from the reader's own browser. So a register
  // written here is either one the page load already wrote, identical because a register is a
  // function of the epoch, the address, the class and the doco, or else a reader who never opened
  // the page, counted through a route built for scripts. Unique readers gate every breakdown, so
  // that figure takes a page read as its evidence and lets `raw_fetch` record the rest.
  if (isRaw) {
    writePoint(
      env,
      buildEventDataPoint("raw_fetch", {
        docoId,
        projectId,
        uaClass: ua.uaClass,
        botFamily: ua.botFamily,
      }),
    );
    return;
  }
  // Built by the same function the beacon and the app fallback use, so one page read reports
  // the same dimensions whichever of the three saw it.
  for (const point of navigationDataPoints(meta, ua, request.cf?.country ?? "")) {
    writePoint(env, point);
  }
  // Every page read, not only a doco's: arriving at the homepage or a browse page from another
  // site is the same fact, and a page naming no doco writes the row against the site subject
  // alone. That is deliberately a wider set than `page_geo`, which is restricted to docos
  // because a country row belongs to a project.
  const referrerHost = hostOf(request.headers.get("referer") ?? "");
  // Nothing is learned from docolin referring itself, and every internal navigation and every
  // hover that prefetches would otherwise make docolin its own busiest referrer.
  if (referrerHost.length > 0 && referrerHost !== url.hostname.toLowerCase()) {
    writePoint(env, buildEventDataPoint("referrer", { docoId, host: referrerHost }));
  }

  await writeVisitorRegisters(
    env,
    request,
    ua.uaClass,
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
