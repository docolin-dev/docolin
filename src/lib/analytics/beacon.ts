import {
  boundBucketValue,
  CLIENT_SEARCH_SURFACES,
  kindBucket,
  rankBucket,
  readTimeBucket,
  scrollBucket,
  type ClientSearchSurface,
} from "./buckets";
import { buildEventDataPoint, CLIENT_BEACON_EVENTS, type AnalyticsDataPoint } from "./events";
import { isUuid } from "./uuid";

export type BeaconEvent = (typeof CLIENT_BEACON_EVENTS)[number];

export interface BeaconInput {
  event: BeaconEvent;
  docoId?: string;
  versionId?: string;
  value?: number;
  bucket?: string;
  surface?: string;
}

export const MAX_BEACON_EVENTS = 50;
export const MAX_BEACON_BYTES = 16_384;

/** A navigation body is three uuids, so it is capped far tighter than an event batch. */
export const MAX_NAVIGATION_BYTES = 1024;

/** A no-store response, the only kind any beacon endpoint returns. */
export function beaconResponse(status = 204): Response {
  return new Response(null, { status, headers: { "cache-control": "private, no-store" } });
}

/**
 * Reads a request body within a byte cap, or reports the status to return.
 *
 * The cap is enforced while reading, because the declared length is only a claim and a chunked
 * request declares none at all. The body is never logged, on success or failure: this is a
 * public, unauthenticated write.
 */
export async function readCappedBody(
  request: Request,
  maxBytes: number,
): Promise<{ body: string } | { status: number }> {
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) return { status: 413 };

  const body = request.body;
  if (body === null) return { body: "" };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let isOverCap = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        isOverCap = true;
        break;
      }
      chunks.push(value);
    }
  } catch {
    return { status: 400 };
  }
  // Outside the read loop: a cancel that rejects must not turn an oversized body into a 400.
  if (isOverCap) {
    await reader.cancel().catch(() => undefined);
    return { status: 413 };
  }

  const joined = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    joined.set(chunk, at);
    at += chunk.byteLength;
  }
  return { body: new TextDecoder().decode(joined) };
}

/** Reads and parses a JSON beacon body, or reports the status to return. */
export async function readBeaconBody(
  request: Request,
  maxBytes: number,
): Promise<{ payload: unknown } | { status: number }> {
  const read = await readCappedBody(request, maxBytes);
  if ("status" in read) return read;
  try {
    return { payload: JSON.parse(read.body) as unknown };
  } catch {
    return { status: 400 };
  }
}

function boundedBucket(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const bounded = boundBucketValue(value);
  return bounded.length > 0 ? bounded : null;
}

// A beacon may only claim a website surface. `mcp` is written server-side, so accepting it here
// would let any browser inflate the AI-search figures.
function surfaceOf(value: unknown): ClientSearchSurface | null {
  return (CLIENT_SEARCH_SURFACES as readonly string[]).includes(value as string)
    ? (value as ClientSearchSurface)
    : null;
}

function finiteValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isBeaconEvent(value: unknown): value is BeaconEvent {
  return typeof value === "string" && (CLIENT_BEACON_EVENTS as readonly string[]).includes(value);
}

/** Converts one hostile beacon item into an already-whitelisted WAE datapoint. */
export function beaconDataPoint(value: unknown): AnalyticsDataPoint | null {
  if (typeof value !== "object" || value === null) return null;
  const input = value as Partial<Record<keyof BeaconInput, unknown>>;
  const docoId = isUuid(input.docoId) ? input.docoId : null;
  const versionId = isUuid(input.versionId) ? input.versionId : "";
  // Rejected here rather than by a catch-all below, so the switch runs on the real union and an
  // event added to CLIENT_BEACON_EVENTS without a case stops compiling instead of being dropped.
  if (!isBeaconEvent(input.event)) return null;
  const event = input.event;

  switch (event) {
    case "read":
    case "code_copy":
    case "markdown_copy":
    case "raw_view":
    case "discussion_open":
    case "chart_copy":
    case "page_next":
    case "page_prev":
    case "page_edit":
    case "source_view":
      return docoId === null ? null : buildEventDataPoint(event, { docoId, versionId });
    case "scroll_depth": {
      const raw = finiteValue(input.value);
      return docoId === null || raw === null
        ? null
        : buildEventDataPoint("scroll_depth", { docoId, bucket: scrollBucket(raw) });
    }
    case "read_time": {
      const raw = finiteValue(input.value);
      // No clamp: `finiteValue` has already refused NaN and the infinities, and readTimeBucket
      // saturates at both ends anyway, so a negative lands in "<20s" and a day-long value in
      // ">1h" either way.
      return docoId === null || raw === null
        ? null
        : buildEventDataPoint("read_time", { docoId, bucket: readTimeBucket(raw) });
    }
    case "kind_click": {
      // The bucket is the kind path of the browse page the reader came from, so it is held to
      // the same shape as a search's kind filter.
      return docoId === null
        ? null
        : buildEventDataPoint("kind_click", {
            docoId,
            bucket: kindBucket(typeof input.bucket === "string" ? input.bucket : null),
          });
    }
    case "tab_choice": {
      const bucket = boundedBucket(input.bucket);
      return docoId === null || bucket === null
        ? null
        : buildEventDataPoint("tab_choice", { docoId, bucket });
    }
    case "search_run":
    case "search_zero": {
      // The bucket is the kind filter the search was scoped to (ALL when unfiltered), never
      // the query. A run is the denominator every other search figure is a share of.
      const surface = surfaceOf(input.surface);
      return surface === null
        ? null
        : buildEventDataPoint(event, {
            surface,
            bucket: kindBucket(typeof input.bucket === "string" ? input.bucket : null),
          });
    }
    case "search_impression": {
      const surface = surfaceOf(input.surface);
      return docoId === null || surface === null
        ? null
        : buildEventDataPoint("search_impression", { surface, docoId });
    }
    case "search_click": {
      const surface = surfaceOf(input.surface);
      const rank = finiteValue(input.value);
      return docoId === null || surface === null || rank === null
        ? null
        : buildEventDataPoint("search_click", {
            surface,
            docoId,
            bucket: rankBucket(Math.floor(rank)),
          });
    }
    default: {
      const unhandled: never = event;
      return unhandled;
    }
  }
}

export function beaconBatchDataPoints(value: unknown): AnalyticsDataPoint[] {
  if (!Array.isArray(value) || value.length > MAX_BEACON_EVENTS) return [];
  const points: AnalyticsDataPoint[] = [];
  for (const item of value) {
    const point = beaconDataPoint(item);
    if (point !== null) points.push(point);
  }
  return points;
}
