/**
 * Whether a request carries the cron secret.
 *
 * This is the only thing between the public internet and two endpoints that change stored data:
 * the rollup rewrites whole days of counters and moves all-time totals, and the export writes a
 * public object anyone can fetch. Both routes ask the same question, so they ask it here.
 *
 * An empty secret refuses everything, without needing a guard for it: the header this would have
 * to match is `Bearer ` with a trailing space, and the Headers API strips surrounding whitespace
 * from a field value, so no request can carry one. A test pins that, because it is a property of
 * the platform rather than of anything visible here.
 */
export function isCronRequest(request: Request, secret: string): boolean {
  return request.headers.get("authorization") === `Bearer ${secret}`;
}
