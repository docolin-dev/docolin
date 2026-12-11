import { fail } from "@sveltejs/kit";
import type { Actions, PageServerLoad } from "./$types";
import { requirePlatformAdmin } from "$lib/server/admin-guard";
import {
  adminHide,
  adminRedact,
  adminUnhide,
  approveDeletion,
  denyDeletion,
  dismissReports,
  listOpenReports,
  listPendingDeletionRequests,
  listRecentActions,
} from "$lib/server/moderation-review";
import { purgeCacheUrls } from "$lib/sync/cache-purge";
import type { ModerationTargetType } from "$lib/moderation-reasons";

// Platform-admin moderation queue: open reports (grouped per target) plus
// pending deletion requests, with the actions to resolve them. Both the load
// and every form action check platform-admin status independently, alongside
// `adminGuardHandle` in `hooks.server.ts`.

export const load: PageServerLoad = async ({ locals }) => {
  requirePlatformAdmin(locals);
  const [reportGroups, deletionRequests, actionLog] = await Promise.all([
    listOpenReports(),
    listPendingDeletionRequests(),
    listRecentActions(),
  ]);
  return { reportGroups, deletionRequests, actionLog };
};

function fieldStr(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === "string" ? v : "";
}

function parseTargetType(raw: string): ModerationTargetType | null {
  if (
    raw === "discussion" ||
    raw === "discussion_reply" ||
    raw === "version" ||
    raw === "discussion_edit" ||
    raw === "discussion_reply_edit"
  ) {
    return raw;
  }
  return null;
}

function schedulePurge(platform: App.Platform | undefined, purgeUrls?: string[]): void {
  if (purgeUrls !== undefined && purgeUrls.length > 0) {
    platform?.context.waitUntil(purgeCacheUrls(purgeUrls));
  }
}

export const actions = {
  dismiss: async ({ request, locals }) => {
    if (!locals.dbUser?.isPlatformAdmin) return fail(403, { error: "forbidden" });
    const form = await request.formData();
    const targetType = parseTargetType(fieldStr(form, "targetType"));
    const targetId = fieldStr(form, "targetId");
    if (targetType === null || targetId.length === 0) return fail(400, { error: "generic" });
    const res = await dismissReports({
      targetType,
      targetId,
      actorUserId: locals.dbUser.id,
      notes: fieldStr(form, "notes").trim(),
    });
    return res.ok ? { ok: true } : fail(404, { error: res.reason });
  },

  hide: async ({ request, locals, platform }) => {
    if (!locals.dbUser?.isPlatformAdmin) return fail(403, { error: "forbidden" });
    const form = await request.formData();
    const targetType = parseTargetType(fieldStr(form, "targetType"));
    const targetId = fieldStr(form, "targetId");
    if (targetType === null || targetId.length === 0) return fail(400, { error: "generic" });
    const res = await adminHide({
      targetType,
      targetId,
      actorUserId: locals.dbUser.id,
      notes: fieldStr(form, "notes").trim(),
    });
    if (!res.ok) {
      return fail(res.reason === "unsupported" ? 400 : 404, { error: res.reason });
    }
    schedulePurge(platform, res.purgeUrls);
    return { ok: true };
  },

  redact: async ({ request, locals, platform }) => {
    if (!locals.dbUser?.isPlatformAdmin) return fail(403, { error: "forbidden" });
    const form = await request.formData();
    const targetType = parseTargetType(fieldStr(form, "targetType"));
    const targetId = fieldStr(form, "targetId");
    const newBody = fieldStr(form, "newBody").trim();
    const expectedRevision = fieldStr(form, "expectedRevision").trim();
    if (
      targetType === null ||
      targetId.length === 0 ||
      newBody.length === 0 ||
      expectedRevision.length === 0
    ) {
      return fail(400, { error: "generic" });
    }
    const res = await adminRedact({
      targetType,
      targetId,
      actorUserId: locals.dbUser.id,
      newBody,
      expectedRevision,
      notes: fieldStr(form, "notes").trim(),
    });
    if (!res.ok) {
      const status = res.reason === "stale" ? 409 : res.reason === "unsupported" ? 400 : 404;
      return fail(status, { error: res.reason, action: "redact", targetId });
    }
    schedulePurge(platform, res.purgeUrls);
    return { ok: true };
  },

  unhide: async ({ request, locals, platform }) => {
    if (!locals.dbUser?.isPlatformAdmin) return fail(403, { error: "forbidden" });
    const form = await request.formData();
    const targetType = parseTargetType(fieldStr(form, "targetType"));
    const targetId = fieldStr(form, "targetId");
    if (targetType === null || targetId.length === 0) return fail(400, { error: "generic" });
    const res = await adminUnhide({
      targetType,
      targetId,
      actorUserId: locals.dbUser.id,
      notes: fieldStr(form, "notes").trim(),
    });
    if (!res.ok) {
      return fail(res.reason === "unsupported" ? 400 : 404, { error: res.reason });
    }
    schedulePurge(platform, res.purgeUrls);
    return { ok: true };
  },

  approve: async ({ request, locals }) => {
    if (!locals.dbUser?.isPlatformAdmin) return fail(403, { error: "forbidden" });
    const form = await request.formData();
    const requestId = fieldStr(form, "requestId");
    if (requestId.length === 0) return fail(400, { error: "generic" });
    const res = await approveDeletion({
      requestId,
      actorUserId: locals.dbUser.id,
      notes: fieldStr(form, "notes").trim(),
    });
    return res.ok ? { ok: true } : fail(404, { error: res.reason });
  },

  deny: async ({ request, locals, platform }) => {
    if (!locals.dbUser?.isPlatformAdmin) return fail(403, { error: "forbidden" });
    const form = await request.formData();
    const requestId = fieldStr(form, "requestId");
    if (requestId.length === 0) return fail(400, { error: "generic" });
    const res = await denyDeletion({
      requestId,
      actorUserId: locals.dbUser.id,
      notes: fieldStr(form, "notes").trim(),
    });
    if (!res.ok) return fail(404, { error: res.reason });
    schedulePurge(platform, res.purgeUrls);
    return { ok: true };
  },
} satisfies Actions;
