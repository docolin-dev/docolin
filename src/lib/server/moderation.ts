import { and, count, eq, sql } from "drizzle-orm";
import {
  REPORT_REASONS,
  type ModerationTargetType,
  type ReportReason,
} from "$lib/moderation-reasons";
import { isUuid } from "$lib/doco-urls";
import { db } from "$lib/server/db";
import { contentRowIsVisible } from "$lib/server/discussions";
import {
  deletionRequests,
  discussionEdits,
  discussionReplies,
  discussionReplyEdits,
  discussions,
  docos,
  inboxMessages,
  moderationActions,
  orgs,
  projects,
  reports,
  versions,
} from "$lib/server/db/schema";

// Submission layer for moderation: filing reports and deletion requests against
// any moderatable target. The review side (admin queue, approve / deny / hide /
// redact) lives in moderation-review.ts. Inbox bodies are stored as plain text
// at write time (the recipient's locale isn't known then), matching the
// existing notification convention in $lib/server/discussions.

// Re-exported from the client-safe module so server callers keep importing the
// target-type from here while dialogs import it from $lib/moderation-reasons.
export type { ModerationTargetType };

// Reasons that route straight to platform staff (time-sensitive or legal).
// The rest are doco-moderator business. Reports against a doco / version always
// route to admins regardless of reason (per the moderation design).
const ADMIN_ROUTED_REASONS = new Set<ReportReason>([
  "csam",
  "ncii",
  "threat_violence",
  "self_harm",
  "doxxing",
  "leaked_secret",
  "defamation",
  "impersonation",
  "embargo_violation",
  "copyright",
]);

export function reportRoutesToAdmin(
  reason: ReportReason,
  targetType: ModerationTargetType,
): boolean {
  if (targetType === "version") return true;
  return ADMIN_ROUTED_REASONS.has(reason);
}

function isReportReason(value: string): value is ReportReason {
  return (REPORT_REASONS as readonly string[]).includes(value);
}

// Drizzle transaction handle, derived from db.transaction's callback so the
// hide helpers can run inside the same transaction as the request insert.
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type DbClient = typeof db | Tx;

// Versions have no hide columns and the viewer's version resolution isn't
// hide-aware yet, so version takedown rendering is deferred. A version deletion
// request is still recorded for the admin queue, it just doesn't auto-hide.
function isHideableTarget(targetType: ModerationTargetType): boolean {
  return targetType !== "version";
}

export interface EditHistoryTarget {
  kind: "discussion" | "reply";
  id: string;
}

export interface TargetHideState {
  hiddenAt: Date | null;
  hiddenByUserId: string | null;
  hiddenReason: string | null;
  hiddenUntil: Date | null;
}

export interface ResolvedTarget {
  // Canonical lowercase DB UUID of the matched target row.
  id: string;
  docoId: string;
  // Parent discussion id for discussion / reply / edit targets; null for versions.
  discussionId: string | null;
  // Parent discussion number + title for building canonical purge refs under lock.
  discussionRef?: { number: number; title: string };
  // Canonical reply id for reply / reply-edit targets; null otherwise.
  replyId: string | null;
  // The content's author (null for version rows synced without a creator).
  authorUserId: string | null;
  // True when the target and every ancestor row (reply / parent discussion)
  // are currently publicly visible (not hidden, or embargo window elapsed).
  // Always true for versions. Public report/deletion paths require this;
  // admin cache-purge lookups still resolve hidden targets.
  isVisible: boolean;
  // Target row's own hide provenance, populated when `lockForUpdate` is true on
  // hideable targets so deletion-request resolution can verify ownership.
  targetHide?: TargetHideState;
  // Post or reply whose `/api/discussions/edits/{kind}/{id}` response depends
  // on this target, set for discussions, replies, and their edit-history rows.
  editHistoryTarget?: EditHistoryTarget;
}

// Route-context scope required on public moderation submissions so a request
// sent to one thread or doco page cannot target content from another thread,
// doco, or pinned version.
export type ModerationTargetScope =
  | { kind: "discussion"; discussionId: string }
  | { kind: "version"; docoId: string; versionId: string };

function targetMatchesScope(
  targetType: ModerationTargetType,
  target: ResolvedTarget,
  scope: ModerationTargetScope,
): boolean {
  if (scope.kind === "discussion") {
    return targetType !== "version" && target.discussionId === scope.discussionId;
  }
  return (
    targetType === "version" && target.docoId === scope.docoId && target.id === scope.versionId
  );
}

// Resolves a target to the doco it belongs to (for moderator scoping), its
// parent discussion/reply identity (for route-context binding), its public
// visibility across the target + parent chain, and its author (for
// notifications + author-vs-moderator permission). Returns null for a missing
// or non-UUID target. When `lockForUpdate` is true, locks rows strictly in
// parent-to-child order (discussions -> discussion_replies -> edit row) with
// FOR NO KEY UPDATE so concurrent moderation serializes without conflicting
// with FK KEY SHARE locks or inverting lock order.
export async function resolveTarget(
  targetType: ModerationTargetType,
  targetId: string,
  options?: { tx?: Tx; lockForUpdate?: boolean },
): Promise<ResolvedTarget | null> {
  if (!isUuid(targetId)) return null;
  const client: DbClient = options?.tx ?? db;
  const lock = options?.lockForUpdate === true;
  switch (targetType) {
    case "discussion": {
      if (lock) {
        const r = await client
          .select({
            id: discussions.id,
            docoId: discussions.docoId,
            number: discussions.number,
            title: discussions.title,
            author: discussions.createdByUserId,
            hiddenAt: discussions.hiddenAt,
            hiddenByUserId: discussions.hiddenByUserId,
            hiddenReason: discussions.hiddenReason,
            hiddenUntil: discussions.hiddenUntil,
          })
          .from(discussions)
          .where(eq(discussions.id, targetId))
          .limit(1)
          .for("no key update");
        return r[0]
          ? {
              id: r[0].id,
              docoId: r[0].docoId,
              discussionId: r[0].id,
              discussionRef: { number: r[0].number, title: r[0].title },
              replyId: null,
              authorUserId: r[0].author,
              isVisible: contentRowIsVisible({
                hiddenAt: r[0].hiddenAt,
                hiddenUntil: r[0].hiddenUntil,
              }),
              targetHide: {
                hiddenAt: r[0].hiddenAt,
                hiddenByUserId: r[0].hiddenByUserId,
                hiddenReason: r[0].hiddenReason,
                hiddenUntil: r[0].hiddenUntil,
              },
              editHistoryTarget: { kind: "discussion", id: r[0].id },
            }
          : null;
      }
      const r = await client
        .select({
          id: discussions.id,
          docoId: discussions.docoId,
          number: discussions.number,
          title: discussions.title,
          author: discussions.createdByUserId,
          hiddenAt: discussions.hiddenAt,
          hiddenUntil: discussions.hiddenUntil,
        })
        .from(discussions)
        .where(eq(discussions.id, targetId))
        .limit(1);
      return r[0]
        ? {
            id: r[0].id,
            docoId: r[0].docoId,
            discussionId: r[0].id,
            discussionRef: { number: r[0].number, title: r[0].title },
            replyId: null,
            authorUserId: r[0].author,
            isVisible: contentRowIsVisible({
              hiddenAt: r[0].hiddenAt,
              hiddenUntil: r[0].hiddenUntil,
            }),
            editHistoryTarget: { kind: "discussion", id: r[0].id },
          }
        : null;
    }
    case "discussion_reply": {
      if (lock) {
        const parentLookup = await client
          .select({ discussionId: discussionReplies.discussionId })
          .from(discussionReplies)
          .where(eq(discussionReplies.id, targetId))
          .limit(1);
        if (!parentLookup[0]) return null;
        const discRows = await client
          .select({
            id: discussions.id,
            docoId: discussions.docoId,
            number: discussions.number,
            title: discussions.title,
            hiddenAt: discussions.hiddenAt,
            hiddenUntil: discussions.hiddenUntil,
          })
          .from(discussions)
          .where(eq(discussions.id, parentLookup[0].discussionId))
          .limit(1)
          .for("no key update");
        if (!discRows[0]) return null;
        const replyRows = await client
          .select({
            id: discussionReplies.id,
            discussionId: discussionReplies.discussionId,
            author: discussionReplies.createdByUserId,
            hiddenAt: discussionReplies.hiddenAt,
            hiddenByUserId: discussionReplies.hiddenByUserId,
            hiddenReason: discussionReplies.hiddenReason,
            hiddenUntil: discussionReplies.hiddenUntil,
          })
          .from(discussionReplies)
          .where(
            and(
              eq(discussionReplies.id, targetId),
              eq(discussionReplies.discussionId, discRows[0].id),
            ),
          )
          .limit(1)
          .for("no key update");
        if (!replyRows[0]) return null;
        return {
          id: replyRows[0].id,
          docoId: discRows[0].docoId,
          discussionId: replyRows[0].discussionId,
          discussionRef: { number: discRows[0].number, title: discRows[0].title },
          replyId: replyRows[0].id,
          authorUserId: replyRows[0].author,
          isVisible:
            contentRowIsVisible({
              hiddenAt: replyRows[0].hiddenAt,
              hiddenUntil: replyRows[0].hiddenUntil,
            }) &&
            contentRowIsVisible({
              hiddenAt: discRows[0].hiddenAt,
              hiddenUntil: discRows[0].hiddenUntil,
            }),
          targetHide: {
            hiddenAt: replyRows[0].hiddenAt,
            hiddenByUserId: replyRows[0].hiddenByUserId,
            hiddenReason: replyRows[0].hiddenReason,
            hiddenUntil: replyRows[0].hiddenUntil,
          },
          editHistoryTarget: { kind: "reply", id: replyRows[0].id },
        };
      }
      const r = await client
        .select({
          id: discussionReplies.id,
          docoId: discussions.docoId,
          discussionId: discussionReplies.discussionId,
          number: discussions.number,
          title: discussions.title,
          author: discussionReplies.createdByUserId,
          replyHiddenAt: discussionReplies.hiddenAt,
          replyHiddenUntil: discussionReplies.hiddenUntil,
          discHiddenAt: discussions.hiddenAt,
          discHiddenUntil: discussions.hiddenUntil,
        })
        .from(discussionReplies)
        .innerJoin(discussions, eq(discussions.id, discussionReplies.discussionId))
        .where(eq(discussionReplies.id, targetId))
        .limit(1);
      return r[0]
        ? {
            id: r[0].id,
            docoId: r[0].docoId,
            discussionId: r[0].discussionId,
            discussionRef: { number: r[0].number, title: r[0].title },
            replyId: r[0].id,
            authorUserId: r[0].author,
            isVisible:
              contentRowIsVisible({
                hiddenAt: r[0].replyHiddenAt,
                hiddenUntil: r[0].replyHiddenUntil,
              }) &&
              contentRowIsVisible({
                hiddenAt: r[0].discHiddenAt,
                hiddenUntil: r[0].discHiddenUntil,
              }),
            editHistoryTarget: { kind: "reply", id: r[0].id },
          }
        : null;
    }
    case "version": {
      const q = client
        .select({
          id: versions.id,
          docoId: versions.docoId,
          author: versions.createdByUserId,
        })
        .from(versions)
        .where(eq(versions.id, targetId))
        .limit(1);
      const r = await (lock ? q.for("no key update") : q);
      return r[0]
        ? {
            id: r[0].id,
            docoId: r[0].docoId,
            discussionId: null,
            replyId: null,
            authorUserId: r[0].author,
            isVisible: true,
          }
        : null;
    }
    case "discussion_edit": {
      if (lock) {
        const parentLookup = await client
          .select({ discussionId: discussionEdits.discussionId })
          .from(discussionEdits)
          .where(eq(discussionEdits.id, targetId))
          .limit(1);
        if (!parentLookup[0]) return null;
        const discRows = await client
          .select({
            id: discussions.id,
            docoId: discussions.docoId,
            number: discussions.number,
            title: discussions.title,
            hiddenAt: discussions.hiddenAt,
            hiddenUntil: discussions.hiddenUntil,
          })
          .from(discussions)
          .where(eq(discussions.id, parentLookup[0].discussionId))
          .limit(1)
          .for("no key update");
        if (!discRows[0]) return null;
        const editRows = await client
          .select({
            id: discussionEdits.id,
            discussionId: discussionEdits.discussionId,
            author: discussionEdits.editedByUserId,
            hiddenAt: discussionEdits.hiddenAt,
            hiddenByUserId: discussionEdits.hiddenByUserId,
            hiddenReason: discussionEdits.hiddenReason,
            hiddenUntil: discussionEdits.hiddenUntil,
          })
          .from(discussionEdits)
          .where(
            and(eq(discussionEdits.id, targetId), eq(discussionEdits.discussionId, discRows[0].id)),
          )
          .limit(1)
          .for("no key update");
        if (!editRows[0]) return null;
        return {
          id: editRows[0].id,
          docoId: discRows[0].docoId,
          discussionId: editRows[0].discussionId,
          discussionRef: { number: discRows[0].number, title: discRows[0].title },
          replyId: null,
          authorUserId: editRows[0].author,
          isVisible:
            contentRowIsVisible({
              hiddenAt: editRows[0].hiddenAt,
              hiddenUntil: editRows[0].hiddenUntil,
            }) &&
            contentRowIsVisible({
              hiddenAt: discRows[0].hiddenAt,
              hiddenUntil: discRows[0].hiddenUntil,
            }),
          targetHide: {
            hiddenAt: editRows[0].hiddenAt,
            hiddenByUserId: editRows[0].hiddenByUserId,
            hiddenReason: editRows[0].hiddenReason,
            hiddenUntil: editRows[0].hiddenUntil,
          },
          editHistoryTarget: { kind: "discussion", id: editRows[0].discussionId },
        };
      }
      const r = await client
        .select({
          id: discussionEdits.id,
          docoId: discussions.docoId,
          number: discussions.number,
          title: discussions.title,
          author: discussionEdits.editedByUserId,
          discussionId: discussionEdits.discussionId,
          editHiddenAt: discussionEdits.hiddenAt,
          editHiddenUntil: discussionEdits.hiddenUntil,
          discHiddenAt: discussions.hiddenAt,
          discHiddenUntil: discussions.hiddenUntil,
        })
        .from(discussionEdits)
        .innerJoin(discussions, eq(discussions.id, discussionEdits.discussionId))
        .where(eq(discussionEdits.id, targetId))
        .limit(1);
      return r[0]
        ? {
            id: r[0].id,
            docoId: r[0].docoId,
            discussionId: r[0].discussionId,
            discussionRef: { number: r[0].number, title: r[0].title },
            replyId: null,
            authorUserId: r[0].author,
            isVisible:
              contentRowIsVisible({
                hiddenAt: r[0].editHiddenAt,
                hiddenUntil: r[0].editHiddenUntil,
              }) &&
              contentRowIsVisible({
                hiddenAt: r[0].discHiddenAt,
                hiddenUntil: r[0].discHiddenUntil,
              }),
            editHistoryTarget: { kind: "discussion", id: r[0].discussionId },
          }
        : null;
    }
    case "discussion_reply_edit": {
      if (lock) {
        const parentLookup = await client
          .select({
            replyId: discussionReplyEdits.discussionReplyId,
            discussionId: discussionReplies.discussionId,
          })
          .from(discussionReplyEdits)
          .innerJoin(
            discussionReplies,
            eq(discussionReplies.id, discussionReplyEdits.discussionReplyId),
          )
          .where(eq(discussionReplyEdits.id, targetId))
          .limit(1);
        if (!parentLookup[0]) return null;
        const discRows = await client
          .select({
            id: discussions.id,
            docoId: discussions.docoId,
            number: discussions.number,
            title: discussions.title,
            hiddenAt: discussions.hiddenAt,
            hiddenUntil: discussions.hiddenUntil,
          })
          .from(discussions)
          .where(eq(discussions.id, parentLookup[0].discussionId))
          .limit(1)
          .for("no key update");
        if (!discRows[0]) return null;
        const replyRows = await client
          .select({
            id: discussionReplies.id,
            discussionId: discussionReplies.discussionId,
            hiddenAt: discussionReplies.hiddenAt,
            hiddenUntil: discussionReplies.hiddenUntil,
          })
          .from(discussionReplies)
          .where(
            and(
              eq(discussionReplies.id, parentLookup[0].replyId),
              eq(discussionReplies.discussionId, discRows[0].id),
            ),
          )
          .limit(1)
          .for("no key update");
        if (!replyRows[0]) return null;
        const editRows = await client
          .select({
            id: discussionReplyEdits.id,
            replyId: discussionReplyEdits.discussionReplyId,
            author: discussionReplyEdits.editedByUserId,
            hiddenAt: discussionReplyEdits.hiddenAt,
            hiddenByUserId: discussionReplyEdits.hiddenByUserId,
            hiddenReason: discussionReplyEdits.hiddenReason,
            hiddenUntil: discussionReplyEdits.hiddenUntil,
          })
          .from(discussionReplyEdits)
          .where(
            and(
              eq(discussionReplyEdits.id, targetId),
              eq(discussionReplyEdits.discussionReplyId, replyRows[0].id),
            ),
          )
          .limit(1)
          .for("no key update");
        if (!editRows[0]) return null;
        return {
          id: editRows[0].id,
          docoId: discRows[0].docoId,
          discussionId: replyRows[0].discussionId,
          discussionRef: { number: discRows[0].number, title: discRows[0].title },
          replyId: editRows[0].replyId,
          authorUserId: editRows[0].author,
          isVisible:
            contentRowIsVisible({
              hiddenAt: editRows[0].hiddenAt,
              hiddenUntil: editRows[0].hiddenUntil,
            }) &&
            contentRowIsVisible({
              hiddenAt: replyRows[0].hiddenAt,
              hiddenUntil: replyRows[0].hiddenUntil,
            }) &&
            contentRowIsVisible({
              hiddenAt: discRows[0].hiddenAt,
              hiddenUntil: discRows[0].hiddenUntil,
            }),
          targetHide: {
            hiddenAt: editRows[0].hiddenAt,
            hiddenByUserId: editRows[0].hiddenByUserId,
            hiddenReason: editRows[0].hiddenReason,
            hiddenUntil: editRows[0].hiddenUntil,
          },
          editHistoryTarget: { kind: "reply", id: editRows[0].replyId },
        };
      }
      const r = await client
        .select({
          id: discussionReplyEdits.id,
          docoId: discussions.docoId,
          discussionId: discussionReplies.discussionId,
          number: discussions.number,
          title: discussions.title,
          author: discussionReplyEdits.editedByUserId,
          replyId: discussionReplyEdits.discussionReplyId,
          editHiddenAt: discussionReplyEdits.hiddenAt,
          editHiddenUntil: discussionReplyEdits.hiddenUntil,
          replyHiddenAt: discussionReplies.hiddenAt,
          replyHiddenUntil: discussionReplies.hiddenUntil,
          discHiddenAt: discussions.hiddenAt,
          discHiddenUntil: discussions.hiddenUntil,
        })
        .from(discussionReplyEdits)
        .innerJoin(
          discussionReplies,
          eq(discussionReplies.id, discussionReplyEdits.discussionReplyId),
        )
        .innerJoin(discussions, eq(discussions.id, discussionReplies.discussionId))
        .where(eq(discussionReplyEdits.id, targetId))
        .limit(1);
      return r[0]
        ? {
            id: r[0].id,
            docoId: r[0].docoId,
            discussionId: r[0].discussionId,
            discussionRef: { number: r[0].number, title: r[0].title },
            replyId: r[0].replyId,
            authorUserId: r[0].author,
            isVisible:
              contentRowIsVisible({
                hiddenAt: r[0].editHiddenAt,
                hiddenUntil: r[0].editHiddenUntil,
              }) &&
              contentRowIsVisible({
                hiddenAt: r[0].replyHiddenAt,
                hiddenUntil: r[0].replyHiddenUntil,
              }) &&
              contentRowIsVisible({
                hiddenAt: r[0].discHiddenAt,
                hiddenUntil: r[0].discHiddenUntil,
              }),
            editHistoryTarget: { kind: "reply", id: r[0].replyId },
          }
        : null;
    }
  }
}

// Every `/api/discussions/edits/{kind}/{id}` target whose public response
// changes when `targetType`/`target` is hidden, redacted, or unhidden. Hiding
// a discussion hides its replies' edit-history endpoints too (including replies
// with no edits, whose cached `200 {"versions":[]}` turns into a 404), so
// include every reply belonging to that thread. Note: Cloudflare purges 30 URLs
// per API call, so threads with ~1,400+ replies may hit the Workers free-tier
// 50-subrequest budget on the tail; thread/list URLs are ordered first.
export async function listAffectedEditHistoryTargets(
  targetType: ModerationTargetType,
  target: Pick<ResolvedTarget, "id" | "editHistoryTarget">,
  client: DbClient = db,
): Promise<EditHistoryTarget[]> {
  const out: EditHistoryTarget[] = [];
  if (target.editHistoryTarget !== undefined) out.push(target.editHistoryTarget);
  if (targetType === "discussion") {
    const replies = await client
      .select({ id: discussionReplies.id })
      .from(discussionReplies)
      .where(eq(discussionReplies.discussionId, target.id));
    for (const reply of replies) {
      out.push({ kind: "reply", id: reply.id });
    }
  }
  return out;
}

// The user who can moderate a doco at the org level (platform admins are
// handled separately by the caller). Currently the owning org's admin; org-role
// permissions are a later extension point.
export async function getDocoOwnerOrgAdminUserId(docoId: string): Promise<string | null> {
  const r = await db
    .select({ adminUserId: orgs.adminUserId })
    .from(docos)
    .innerJoin(projects, eq(projects.id, docos.projectId))
    .innerJoin(orgs, eq(orgs.id, projects.ownerOrgId))
    .where(eq(docos.id, docoId))
    .limit(1);
  return r[0]?.adminUserId ?? null;
}

// Marks a target hidden from public reads. No-op for versions. Used by the
// deletion-request flow and by direct admin hides (moderation-review.ts).
export async function hideContent(
  tx: Tx,
  targetType: ModerationTargetType,
  targetId: string,
  byUserId: string,
  reason: string,
  hiddenAt: Date = new Date(),
): Promise<void> {
  const values = {
    hiddenAt,
    hiddenByUserId: byUserId,
    hiddenReason: reason,
    hiddenUntil: null,
  };
  switch (targetType) {
    case "discussion":
      await tx.update(discussions).set(values).where(eq(discussions.id, targetId));
      return;
    case "discussion_reply":
      await tx.update(discussionReplies).set(values).where(eq(discussionReplies.id, targetId));
      return;
    case "discussion_edit":
      await tx.update(discussionEdits).set(values).where(eq(discussionEdits.id, targetId));
      return;
    case "discussion_reply_edit":
      await tx
        .update(discussionReplyEdits)
        .set(values)
        .where(eq(discussionReplyEdits.id, targetId));
      return;
    case "version":
      return;
  }
}

// Reverses a hide (deny a deletion request, admin unhide). Clears the embargo
// window too. No-op for versions.
export async function unhideContent(
  tx: Tx,
  targetType: ModerationTargetType,
  targetId: string,
): Promise<void> {
  const values = {
    hiddenAt: null,
    hiddenByUserId: null,
    hiddenReason: null,
    hiddenUntil: null,
  };
  switch (targetType) {
    case "discussion":
      await tx.update(discussions).set(values).where(eq(discussions.id, targetId));
      return;
    case "discussion_reply":
      await tx.update(discussionReplies).set(values).where(eq(discussionReplies.id, targetId));
      return;
    case "discussion_edit":
      await tx.update(discussionEdits).set(values).where(eq(discussionEdits.id, targetId));
      return;
    case "discussion_reply_edit":
      await tx
        .update(discussionReplyEdits)
        .set(values)
        .where(eq(discussionReplyEdits.id, targetId));
      return;
    case "version":
      return;
  }
}

// Privacy redaction: the admin edits the body in place to scrub the offending
// part (a leaked secret, someone's private data) while preserving as much of the
// content as possible. `newBody` replaces the original, which is destroyed; the
// redacted version stays publicly visible. Irreversible (the original is gone).
// Clears any prior hide so the redacted content is visible and advances
// redactedAt monotonically so redaction round trips invalidate prior revision
// tokens. No-op for versions.
export async function redactContent(
  tx: Tx,
  targetType: ModerationTargetType,
  targetId: string,
  byUserId: string,
  reason: string,
  newBody: string,
): Promise<void> {
  const baseRedactState = {
    isRedacted: true,
    redactedByUserId: byUserId,
    redactedReason: reason,
    hiddenAt: null,
    hiddenByUserId: null,
    hiddenReason: null,
    hiddenUntil: null,
  };
  switch (targetType) {
    case "discussion":
      await tx
        .update(discussions)
        .set({
          bodyText: newBody,
          redactedAt: sql`greatest(now(), coalesce(${discussions.redactedAt} + interval '1 millisecond', now()))`,
          ...baseRedactState,
        })
        .where(eq(discussions.id, targetId));
      return;
    case "discussion_reply":
      await tx
        .update(discussionReplies)
        .set({
          bodyText: newBody,
          redactedAt: sql`greatest(now(), coalesce(${discussionReplies.redactedAt} + interval '1 millisecond', now()))`,
          ...baseRedactState,
        })
        .where(eq(discussionReplies.id, targetId));
      return;
    case "discussion_edit":
      await tx
        .update(discussionEdits)
        .set({
          priorBodyText: newBody,
          redactedAt: sql`greatest(now(), coalesce(${discussionEdits.redactedAt} + interval '1 millisecond', now()))`,
          ...baseRedactState,
        })
        .where(eq(discussionEdits.id, targetId));
      return;
    case "discussion_reply_edit":
      await tx
        .update(discussionReplyEdits)
        .set({
          priorBodyText: newBody,
          redactedAt: sql`greatest(now(), coalesce(${discussionReplyEdits.redactedAt} + interval '1 millisecond', now()))`,
          ...baseRedactState,
        })
        .where(eq(discussionReplyEdits.id, targetId));
      return;
    case "version":
      return;
  }
}

// Builds an inbox markdown body with an optional "open it" link.
function notificationBody(text: string, targetUrl: string | undefined): string {
  if (targetUrl === undefined) return text;
  return `${text}

[Open it](${targetUrl}){ .md-button .md-button--primary }`;
}

function canonicalTargetUrl(
  baseUrl: string | undefined,
  target: Pick<ResolvedTarget, "replyId">,
): string | undefined {
  if (baseUrl === undefined) return undefined;
  return target.replyId !== null ? `${baseUrl}#comment-${target.replyId}` : baseUrl;
}

export type ReportResult = { ok: true } | { ok: false; reason: "not_found" | "invalid_reason" };

// Files a report. Logged-in callers only (enforced at the action). Records the
// number of prior dismissed reports on the same target (a volume signal for the
// admin queue's priority sort) and notifies the author once per open-report
// cycle, without ever revealing who reported them.
export async function submitReport(args: {
  targetType: ModerationTargetType;
  targetId: string;
  scope: ModerationTargetScope;
  reportedByUserId: string;
  reason: string;
  details: string;
  targetUrl?: string;
}): Promise<ReportResult> {
  if (!isReportReason(args.reason)) return { ok: false, reason: "invalid_reason" };
  const target = await resolveTarget(args.targetType, args.targetId);
  if (
    target === null ||
    !target.isVisible ||
    !targetMatchesScope(args.targetType, target, args.scope)
  ) {
    return { ok: false, reason: "not_found" };
  }

  const targetMatch = and(eq(reports.targetType, args.targetType), eq(reports.targetId, target.id));
  const dismissed = await db
    .select({ c: count() })
    .from(reports)
    .where(and(targetMatch, eq(reports.status, "dismissed")));
  const openExisting = await db
    .select({ id: reports.id })
    .from(reports)
    .where(and(targetMatch, eq(reports.status, "open")))
    .limit(1);

  await db.insert(reports).values({
    targetType: args.targetType,
    targetId: target.id,
    reportedByUserId: args.reportedByUserId,
    reason: args.reason,
    details: args.details.length > 0 ? args.details : null,
    dismissalThenReReportCount: dismissed[0]?.c ?? 0,
  });

  const resolvedUrl = canonicalTargetUrl(args.targetUrl, target);
  if (
    openExisting.length === 0 &&
    target.authorUserId !== null &&
    target.authorUserId !== args.reportedByUserId
  ) {
    await db.insert(inboxMessages).values({
      userId: target.authorUserId,
      kind: "report_filed_against_you",
      subject: "Your content was reported",
      preview: "It's under review. We never share who reported content.",
      bodyMarkdown: notificationBody(
        "Some of your content was reported and is now under review. We don't share who reported it or the specific reason while the review is open. If we take any action, you'll hear from us here.",
        resolvedUrl,
      ),
      linkUrl: resolvedUrl ?? null,
      relatedRecordId: target.id,
    });
  }

  return { ok: true };
}

export type DeletionRequestResult =
  | {
      ok: true;
      hidden: boolean;
      wasDiscussion: boolean;
      discussionRef?: { number: number; title: string };
      editHistoryTargets: EditHistoryTarget[];
    }
  | { ok: false; reason: "not_found" | "forbidden" | "invalid_reason" };

// Files a deletion request. Two callers converge here:
//   - the content's author deleting their own (reason "author_request")
//   - a moderator requesting deletion of someone's content (a taxonomy reason)
// Filing immediately hides the target (except versions) and records the action.
// Returns wasDiscussion so the caller can redirect away from a now-hidden thread
// when its original post was the target.
export async function fileDeletionRequest(args: {
  targetType: ModerationTargetType;
  targetId: string;
  scope: ModerationTargetScope;
  reason: string;
  details: string;
  user: { id: string; isPlatformAdmin: boolean };
  targetUrl?: string;
}): Promise<DeletionRequestResult> {
  const target = await resolveTarget(args.targetType, args.targetId);
  if (
    target === null ||
    !target.isVisible ||
    !targetMatchesScope(args.targetType, target, args.scope)
  ) {
    return { ok: false, reason: "not_found" };
  }

  const ownerAdmin = await getDocoOwnerOrgAdminUserId(target.docoId);
  const isAuthor = target.authorUserId !== null && target.authorUserId === args.user.id;
  const canModerate =
    args.user.isPlatformAdmin || (ownerAdmin !== null && ownerAdmin === args.user.id);

  if (args.reason === "author_request") {
    if (!isAuthor) return { ok: false, reason: "forbidden" };
  } else if (!isReportReason(args.reason)) {
    return { ok: false, reason: "invalid_reason" };
  } else if (!canModerate) {
    return { ok: false, reason: "forbidden" };
  }

  const hidden = isHideableTarget(args.targetType);
  const notifyAuthor =
    hidden && target.authorUserId !== null && target.authorUserId !== args.user.id;
  const resolvedUrl = canonicalTargetUrl(args.targetUrl, target);

  return db.transaction(async (tx): Promise<DeletionRequestResult> => {
    // Re-check visibility under row lock so a concurrent staff hide cannot be
    // overwritten by a user/org-mod deletion request (and later unhidden on deny).
    const locked = await resolveTarget(args.targetType, target.id, {
      tx,
      lockForUpdate: hidden,
    });
    if (
      locked === null ||
      !locked.isVisible ||
      !targetMatchesScope(args.targetType, locked, args.scope)
    ) {
      return { ok: false, reason: "not_found" };
    }

    const now = new Date();
    if (hidden) {
      // Close any legacy pending deletion request left behind before a prior
      // unhide or redaction so denying an older request can never undo this hide.
      await tx
        .update(deletionRequests)
        .set({
          status: "denied",
          resolvedAt: now,
          resolutionNotes: "Superseded by newer deletion request",
          updatedAt: now,
        })
        .where(
          and(
            eq(deletionRequests.targetType, args.targetType),
            eq(deletionRequests.targetId, locked.id),
            eq(deletionRequests.status, "pending"),
          ),
        );
    }

    const inserted = await tx
      .insert(deletionRequests)
      .values({
        targetType: args.targetType,
        targetId: locked.id,
        requestedByUserId: args.user.id,
        reason: args.reason,
        details: args.details.length > 0 ? args.details : null,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: deletionRequests.id });
    const requestId = inserted[0].id;

    if (hidden) await hideContent(tx, args.targetType, locked.id, args.user.id, args.reason, now);

    await tx.insert(moderationActions).values({
      actorUserId: args.user.id,
      actionType: "requested_deletion",
      targetType: args.targetType,
      targetId: locked.id,
      relatedRequestId: requestId,
      reason: args.reason,
    });

    if (notifyAuthor && locked.authorUserId !== null) {
      await tx.insert(inboxMessages).values({
        userId: locked.authorUserId,
        kind: "content_hidden",
        subject: "Your content was hidden pending review",
        preview: "A moderator requested its removal. Platform staff will review.",
        bodyMarkdown: notificationBody(
          "A moderator requested the removal of some of your content, so it has been hidden while platform staff review the request. If the request is denied, your content will become visible again.",
          resolvedUrl,
        ),
        linkUrl: resolvedUrl ?? null,
        relatedRecordId: locked.id,
      });
    }

    // Resolve dependent edit-history purge keys inside the transaction so a DB
    // read error rolls back atomically instead of failing post-commit without purging.
    const editHistoryTargets = hidden
      ? await listAffectedEditHistoryTargets(args.targetType, locked, tx)
      : [];

    return {
      ok: true,
      hidden,
      wasDiscussion: args.targetType === "discussion",
      discussionRef: locked.discussionRef,
      editHistoryTargets,
    };
  });
}
