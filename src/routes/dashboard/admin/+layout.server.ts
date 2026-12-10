import type { LayoutServerLoad } from "./$types";
import { ADMIN_CACHE_CONTROL, requirePlatformAdmin } from "$lib/server/admin-guard";

// Platform-admin layout gate. Returns 404 (not 403) for non-admins so the
// existence of admin routes is not revealed. `adminGuardHandle` in
// `hooks.server.ts` already enforces this gate and `private, no-store` for
// every `/dashboard/admin/**` request, and every child `+page.server.ts` load
// also calls `requirePlatformAdmin(locals)` directly because SvelteKit runs
// layout and leaf loads concurrently and can skip layouts on `__data.json`.
export const load: LayoutServerLoad = ({ locals, setHeaders }) => {
  requirePlatformAdmin(locals);
  setHeaders({ "cache-control": ADMIN_CACHE_CONTROL });
  return {};
};
