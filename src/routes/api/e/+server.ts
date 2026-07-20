import type { RequestHandler } from "./$types";
import { DATASET_EVENTS, writeDataPointSafely } from "$lib/analytics/events";
import {
  beaconBatchDataPoints,
  beaconResponse,
  MAX_BEACON_BYTES,
  readBeaconBody,
} from "$lib/analytics/beacon";
import { hasMatchingOrigin } from "$lib/analytics/origin";

// The app's own beacon endpoint. Requests that reach the origin without passing through the edge
// Worker land here, which is every request under `vite dev`; without it those beacons would 404
// and the reader-side analytics would be lost.
//
// It writes only to ANALYTICS_EVENTS: the beacon never carries unique-reader observations (those
// are derived server-side from the request address, which a client cannot be trusted for). The
// binding is undefined in local dev, where the write is simply skipped.

export const POST: RequestHandler = async ({ request, platform }) => {
  if (!hasMatchingOrigin(request)) return beaconResponse(403);

  const body = await readBeaconBody(request, MAX_BEACON_BYTES);
  if ("status" in body) return beaconResponse(body.status);

  const events = platform?.env.ANALYTICS_EVENTS;
  if (events !== undefined) {
    for (const point of beaconBatchDataPoints(body.payload)) {
      // The beacon only ever produces event datapoints; a unique observation here would be a
      // bug, so guard rather than mis-route it to a dataset this binding cannot reach.
      if (point.dataset !== DATASET_EVENTS) continue;
      writeDataPointSafely(events, point);
    }
  }

  return beaconResponse(204);
};
