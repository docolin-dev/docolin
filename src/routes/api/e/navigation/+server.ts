import type { RequestHandler } from "./$types";
import { beaconResponse, MAX_NAVIGATION_BYTES, readCappedBody } from "$lib/analytics/beacon";
import { localeBucket } from "$lib/analytics/buckets";
import { buildEventDataPoint, writeDataPointSafely } from "$lib/analytics/events";
import { parseDocoMeta } from "$lib/analytics/meta";
import { hasMatchingOrigin } from "$lib/analytics/origin";
import { classifyUserAgent } from "$lib/analytics/ua";

// The origin fallback for the navigation beacon, which a client-side move between docos sends
// because no server request is made for it.
//
// The edge Worker handles this when it is in front; without this route those navigations reach a
// 404 and are lost entirely, and `sendBeacon` reports success either way, so nothing surfaces it.
//
// Unlike the edge, this records no unique-reader register: deriving one needs the annual secret,
// which lives only on the edge Worker, and a register computed anywhere else would not match. So
// a navigation counted here contributes reach, not audience.

export const POST: RequestHandler = async ({ request, platform }) => {
  if (!hasMatchingOrigin(request)) return beaconResponse(403);

  const read = await readCappedBody(request, MAX_NAVIGATION_BYTES);
  if ("status" in read) return beaconResponse(read.status);
  const meta = parseDocoMeta(read.body);
  if (meta === null) return beaconResponse(400);

  const events = platform?.env.ANALYTICS_EVENTS;
  const { uaClass, botFamily } = classifyUserAgent(request.headers.get("user-agent"));
  writeDataPointSafely(
    events,
    buildEventDataPoint("page_request", {
      docoId: meta.docoId,
      projectId: meta.projectId,
      uaClass,
      botFamily,
      versionId: meta.versionId,
    }),
  );

  // platform.cf, not the CF-IPCountry header: the country is shown on the public stats page, and
  // the header is absent when IP geolocation is off, while cf is set by the edge itself.
  const country = platform?.cf?.country ?? "";
  if (country.length > 0) {
    writeDataPointSafely(
      events,
      buildEventDataPoint("page_geo", {
        projectId: meta.projectId,
        country,
        locale: localeBucket(meta.locale),
      }),
    );
  }

  return beaconResponse();
};
