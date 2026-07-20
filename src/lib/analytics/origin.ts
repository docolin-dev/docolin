/**
 * Same-origin guard for the public, unauthenticated analytics beacon write. Requires the Fetch
 * Metadata same-origin signal and an Origin header that matches the request's own origin, so a
 * cross-site page cannot drive the write. Shared by the app fallback route and the edge Worker.
 */
export function hasMatchingOrigin(request: Request): boolean {
  if (request.headers.get("sec-fetch-site") !== "same-origin") return false;
  const origin = request.headers.get("origin");
  if (origin === null || !URL.canParse(origin)) return false;
  return new URL(origin).origin === new URL(request.url).origin;
}
