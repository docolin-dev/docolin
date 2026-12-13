// The first server hook consumes this route before sessions and DB setup.
export const fallback = (): Response =>
  new Response(null, { status: 404, headers: { "cache-control": "private, no-store" } });
