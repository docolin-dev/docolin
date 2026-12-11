import { and, desc, eq, gte, inArray, ne, or, sql } from "drizzle-orm";
import { db } from "$lib/server/db";
import { contentRowIsVisible } from "$lib/server/discussions";
import {
  deletionRequests,
  discussionEdits,
  discussionReplies,
  discussionReplyEdits,
  discussions,
  docos,
  gitSources,
  inboxMessages,
  moderationActions,
  orgs,
  projects,
  reports,
  users,
  versions,
} from "$lib/server/db/schema";
import {
  hideContent,
  listAffectedEditHistoryTargets,
  redactContent,
  resolveTarget,
  unhideContent,
  type ModerationTargetType,
  type ResolvedTarget,
} from "$lib/server/moderation";
import { REASON_SEVERITY_ORDER } from "$lib/moderation-reasons";
import {
  discussionEditHistoryUrl,
  discussionRef,
  discussionUrls,
  isUuid,
  pathFromSourcePath,
} from "$lib/doco-urls";

// Review side of moderation: the admin queue's read queries and the actions an
// admin takes (dismiss, hide, redact, approve / deny a deletion request). The
// submission side (filing reports + requests) is in moderation.ts. This surface
// is admin-only and never edge-cached, so it reads originals directly and shows
// hidden content the public can't see.

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type DbClient = typeof db | Tx;

// Public path (no locale prefix; localized in the page) for the doco a target
// belongs to. Null when the doco lost its git source (path can't be rebuilt).
async function docoLocation(
  docoId: string,
  client: DbClient = db,
): Promise<{ orgSlug: string; projectSlug: string; pathFromProjectRoot: string } | null> {
  const r = await client
    .select({
      orgSlug: orgs.slug,
      projectSlug: projects.slug,
      pathInSource: docos.pathInSource,
      subpath: gitSources.subpath,
    })
    .from(docos)
    .innerJoin(projects, eq(projects.id, docos.projectId))
    .innerJoin(orgs, eq(orgs.id, projects.ownerOrgId))
    .innerJoin(gitSources, eq(gitSources.id, docos.gitSourceId))
    .where(eq(docos.id, docoId))
    .limit(1);
  if (r.length === 0) return null;
  const row = r[0];
  if (row.pathInSource === null) return null;
  return {
    orgSlug: row.orgSlug,
    projectSlug: row.projectSlug,
    pathFromProjectRoot: pathFromSourcePath(row.pathInSource, row.subpath),
  };
}

// Computes a revision digest over the content shown to platform staff in the
// moderation queue. Uses `redactedAt` and (for live posts/replies) the
// append-only edit-history count instead of `updatedAt`, so unrelated thread
// activity (new replies, status changes) never triggers false 409s while every
// author edit (including A -> B -> A) and every staff redaction advances the
// token.
export async function computeRevisionToken(args: {
  bodyText: string;
  redactedAt: Date | null;
  editCount?: number;
}): Promise<string> {
  const payload = [
    args.redactedAt !== null ? args.redactedAt.toISOString() : "",
    args.editCount !== undefined ? String(args.editCount) : "",
    args.bodyText,
  ].join("\0");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Correlated edit-history counts shared between queue reads and locked
// redaction rereads. Using eq() inside sql`` keeps both column references
// table-qualified even in single-table selects (where raw column interpolation
// drops the outer table qualifier and would bind both columns to the edit table).
const discussionEditCountSql = sql<number>`(select count(*)::int from ${discussionEdits} where ${eq(discussionEdits.discussionId, discussions.id)})`;
const replyEditCountSql = sql<number>`(select count(*)::int from ${discussionReplyEdits} where ${eq(discussionReplyEdits.discussionReplyId, discussionReplies.id)})`;

export interface TargetView {
  // Original body, shown to the admin (the public read path can't, when hidden).
  // Empty for version targets (the doco body isn't pulled into the queue).
  bodyText: string;
  // Digest of the exact content revision shown to the admin; submitted back on
  // privacy redaction so a concurrent author edit cannot slip an unredacted
  // revision into edit history while staff submits a stale redaction.
  revisionToken: string;
  isRedacted: boolean;
  isHidden: boolean;
  authorUserId: string | null;
  authorHandle: string | null;
  authorDisplayName: string | null;
  // Whether the author's account is tombstoned (deleted). When true, the handle
  // and displayName above are blanked here so a renderer can't leak the retired
  // identity; show "deleted account" instead.
  authorDeleted: boolean;
  // Short human label for the queue row.
  contextLabel: string;
  // Raw path to the content (localized in the page); null if unresolvable.
  url: string | null;
}

// Resolves a moderation target to everything the queue needs to display and
// notify on. Returns null for a missing target.
export async function resolveTargetView(
  targetType: ModerationTargetType,
  targetId: string,
): Promise<TargetView | null> {
  if (!isUuid(targetId)) return null;
  switch (targetType) {
    case "discussion": {
      const r = await db
        .select({
          docoId: discussions.docoId,
          number: discussions.number,
          title: discussions.title,
          bodyText: discussions.bodyText,
          redactedAt: discussions.redactedAt,
          editCount: discussionEditCountSql,
          isRedacted: discussions.isRedacted,
          hiddenAt: discussions.hiddenAt,
          author: discussions.createdByUserId,
          handle: users.handle,
          displayName: users.displayName,
          deletedAt: users.deletedAt,
        })
        .from(discussions)
        .innerJoin(users, eq(users.id, discussions.createdByUserId))
        .where(eq(discussions.id, targetId))
        .limit(1);
      if (!r[0]) return null;
      const loc = await docoLocation(r[0].docoId);
      const ref = discussionRef(r[0].number, r[0].title);
      const authorDeleted = r[0].deletedAt !== null;
      return {
        bodyText: r[0].bodyText,
        revisionToken: await computeRevisionToken({
          bodyText: r[0].bodyText,
          redactedAt: r[0].redactedAt,
          editCount: r[0].editCount,
        }),
        isRedacted: r[0].isRedacted,
        isHidden: r[0].hiddenAt !== null,
        authorUserId: r[0].author,
        authorHandle: authorDeleted ? "" : r[0].handle,
        authorDisplayName: authorDeleted ? null : r[0].displayName,
        authorDeleted,
        contextLabel: `Discussion #${String(r[0].number)}: ${r[0].title}`,
        url: loc
          ? `/${loc.orgSlug}/${loc.projectSlug}/${loc.pathFromProjectRoot}/discussions/${ref}`
          : null,
      };
    }
    case "discussion_reply": {
      const r = await db
        .select({
          docoId: discussions.docoId,
          number: discussions.number,
          title: discussions.title,
          bodyText: discussionReplies.bodyText,
          redactedAt: discussionReplies.redactedAt,
          editCount: replyEditCountSql,
          isRedacted: discussionReplies.isRedacted,
          hiddenAt: discussionReplies.hiddenAt,
          author: discussionReplies.createdByUserId,
          handle: users.handle,
          displayName: users.displayName,
          deletedAt: users.deletedAt,
        })
        .from(discussionReplies)
        .innerJoin(discussions, eq(discussions.id, discussionReplies.discussionId))
        .innerJoin(users, eq(users.id, discussionReplies.createdByUserId))
        .where(eq(discussionReplies.id, targetId))
        .limit(1);
      if (!r[0]) return null;
      const loc = await docoLocation(r[0].docoId);
      const ref = discussionRef(r[0].number, r[0].title);
      const authorDeleted = r[0].deletedAt !== null;
      return {
        bodyText: r[0].bodyText,
        revisionToken: await computeRevisionToken({
          bodyText: r[0].bodyText,
          redactedAt: r[0].redactedAt,
          editCount: r[0].editCount,
        }),
        isRedacted: r[0].isRedacted,
        isHidden: r[0].hiddenAt !== null,
        authorUserId: r[0].author,
        authorHandle: authorDeleted ? "" : r[0].handle,
        authorDisplayName: authorDeleted ? null : r[0].displayName,
        authorDeleted,
        contextLabel: `Reply in #${String(r[0].number)}: ${r[0].title}`,
        url: loc
          ? `/${loc.orgSlug}/${loc.projectSlug}/${loc.pathFromProjectRoot}/discussions/${ref}#comment-${targetId}`
          : null,
      };
    }
    case "version": {
      const r = await db
        .select({
          docoId: versions.docoId,
          title: versions.title,
          author: versions.createdByUserId,
          handle: users.handle,
          displayName: users.displayName,
          deletedAt: users.deletedAt,
        })
        .from(versions)
        .leftJoin(users, eq(users.id, versions.createdByUserId))
        .where(eq(versions.id, targetId))
        .limit(1);
      if (!r[0]) return null;
      const loc = await docoLocation(r[0].docoId);
      const authorDeleted = r[0].deletedAt !== null;
      return {
        bodyText: "",
        revisionToken: "",
        isRedacted: false,
        isHidden: false,
        authorUserId: r[0].author,
        authorHandle: authorDeleted ? "" : r[0].handle,
        authorDisplayName: authorDeleted ? null : r[0].displayName,
        authorDeleted,
        contextLabel: `Doco version: ${r[0].title}`,
        url: loc ? `/${loc.orgSlug}/${loc.projectSlug}/${loc.pathFromProjectRoot}` : null,
      };
    }
    case "discussion_edit": {
      const r = await db
        .select({
          docoId: discussions.docoId,
          number: discussions.number,
          title: discussions.title,
          bodyText: discussionEdits.priorBodyText,
          redactedAt: discussionEdits.redactedAt,
          isRedacted: discussionEdits.isRedacted,
          hiddenAt: discussionEdits.hiddenAt,
          author: discussionEdits.editedByUserId,
          handle: users.handle,
          displayName: users.displayName,
          deletedAt: users.deletedAt,
        })
        .from(discussionEdits)
        .innerJoin(discussions, eq(discussions.id, discussionEdits.discussionId))
        .innerJoin(users, eq(users.id, discussionEdits.editedByUserId))
        .where(eq(discussionEdits.id, targetId))
        .limit(1);
      if (!r[0]) return null;
      const loc = await docoLocation(r[0].docoId);
      const ref = discussionRef(r[0].number, r[0].title);
      const authorDeleted = r[0].deletedAt !== null;
      return {
        bodyText: r[0].bodyText,
        revisionToken: await computeRevisionToken({
          bodyText: r[0].bodyText,
          redactedAt: r[0].redactedAt,
        }),
        isRedacted: r[0].isRedacted,
        isHidden: r[0].hiddenAt !== null,
        authorUserId: r[0].author,
        authorHandle: authorDeleted ? "" : r[0].handle,
        authorDisplayName: authorDeleted ? null : r[0].displayName,
        authorDeleted,
        contextLabel: `Edit-history version of discussion #${String(r[0].number)}`,
        url: loc
          ? `/${loc.orgSlug}/${loc.projectSlug}/${loc.pathFromProjectRoot}/discussions/${ref}`
          : null,
      };
    }
    case "discussion_reply_edit": {
      const r = await db
        .select({
          docoId: discussions.docoId,
          number: discussions.number,
          title: discussions.title,
          replyId: discussionReplyEdits.discussionReplyId,
          bodyText: discussionReplyEdits.priorBodyText,
          redactedAt: discussionReplyEdits.redactedAt,
          isRedacted: discussionReplyEdits.isRedacted,
          hiddenAt: discussionReplyEdits.hiddenAt,
          author: discussionReplyEdits.editedByUserId,
          handle: users.handle,
          displayName: users.displayName,
          deletedAt: users.deletedAt,
        })
        .from(discussionReplyEdits)
        .innerJoin(
          discussionReplies,
          eq(discussionReplies.id, discussionReplyEdits.discussionReplyId),
        )
        .innerJoin(discussions, eq(discussions.id, discussionReplies.discussionId))
        .innerJoin(users, eq(users.id, discussionReplyEdits.editedByUserId))
        .where(eq(discussionReplyEdits.id, targetId))
        .limit(1);
      if (!r[0]) return null;
      const loc = await docoLocation(r[0].docoId);
      const ref = discussionRef(r[0].number, r[0].title);
      const authorDeleted = r[0].deletedAt !== null;
      return {
        bodyText: r[0].bodyText,
        revisionToken: await computeRevisionToken({
          bodyText: r[0].bodyText,
          redactedAt: r[0].redactedAt,
        }),
        isRedacted: r[0].isRedacted,
        isHidden: r[0].hiddenAt !== null,
        authorUserId: r[0].author,
        authorHandle: authorDeleted ? "" : r[0].handle,
        authorDisplayName: authorDeleted ? null : r[0].displayName,
        authorDeleted,
        contextLabel: `Edit-history version of a reply in #${String(r[0].number)}`,
        url: loc
          ? `/${loc.orgSlug}/${loc.projectSlug}/${loc.pathFromProjectRoot}/discussions/${ref}#comment-${r[0].replyId}`
          : null,
      };
    }
  }
}

export interface QueueReport {
  id: string;
  reason: string;
  details: string | null;
  reporterHandle: string;
  reporterDisplayName: string | null;
  createdAt: string;
}

export interface ReportGroup {
  targetType: ModerationTargetType;
  targetId: string;
  count: number;
  reReportCount: number;
  latestAt: string;
  reports: QueueReport[];
  target: TargetView | null;
}

const QUEUE_LIMIT = 200;

// Open reports, grouped by the target they're against. Groups sort by report
// volume then recency, which is a rough stand-in for the full priority score
// (severity / age / re-report weighting) until that's tuned from real data.
export async function listOpenReports(): Promise<ReportGroup[]> {
  const rows = await db
    .select({
      id: reports.id,
      targetType: reports.targetType,
      targetId: reports.targetId,
      reason: reports.reason,
      details: reports.details,
      reReport: reports.dismissalThenReReportCount,
      createdAt: reports.createdAt,
      reporterHandle: users.handle,
      reporterDisplayName: users.displayName,
    })
    .from(reports)
    .innerJoin(users, eq(users.id, reports.reportedByUserId))
    .where(eq(reports.status, "open"))
    .orderBy(desc(reports.createdAt))
    .limit(QUEUE_LIMIT);

  const groups = new Map<string, ReportGroup>();
  for (const r of rows) {
    const key = `${r.targetType}:${r.targetId}`;
    let g = groups.get(key);
    if (g === undefined) {
      g = {
        targetType: r.targetType,
        targetId: r.targetId,
        count: 0,
        reReportCount: r.reReport,
        latestAt: r.createdAt.toISOString(),
        reports: [],
        target: null,
      };
      groups.set(key, g);
    }
    g.count += 1;
    g.reReportCount = Math.max(g.reReportCount, r.reReport);
    g.reports.push({
      id: r.id,
      reason: r.reason,
      details: r.details,
      reporterHandle: r.reporterHandle,
      reporterDisplayName: r.reporterDisplayName,
      createdAt: r.createdAt.toISOString(),
    });
  }

  const list = [...groups.values()];
  for (const g of list) g.target = await resolveTargetView(g.targetType, g.targetId);
  list.sort((a, b) => b.count - a.count || b.latestAt.localeCompare(a.latestAt));
  return list;
}

export interface QueueDeletionRequest {
  id: string;
  targetType: ModerationTargetType;
  targetId: string;
  reason: string;
  details: string | null;
  requesterHandle: string;
  requesterDisplayName: string | null;
  createdAt: string;
  target: TargetView | null;
}

// Pending deletion requests, newest first.
export async function listPendingDeletionRequests(): Promise<QueueDeletionRequest[]> {
  const rows = await db
    .select({
      id: deletionRequests.id,
      targetType: deletionRequests.targetType,
      targetId: deletionRequests.targetId,
      reason: deletionRequests.reason,
      details: deletionRequests.details,
      createdAt: deletionRequests.createdAt,
      requesterHandle: users.handle,
      requesterDisplayName: users.displayName,
    })
    .from(deletionRequests)
    .innerJoin(users, eq(users.id, deletionRequests.requestedByUserId))
    .where(eq(deletionRequests.status, "pending"))
    .orderBy(desc(deletionRequests.createdAt))
    .limit(QUEUE_LIMIT);

  const out: QueueDeletionRequest[] = [];
  for (const r of rows) {
    out.push({
      id: r.id,
      targetType: r.targetType,
      targetId: r.targetId,
      reason: r.reason,
      details: r.details,
      requesterHandle: r.requesterHandle,
      requesterDisplayName: r.requesterDisplayName,
      createdAt: r.createdAt.toISOString(),
      target: await resolveTargetView(r.targetType, r.targetId),
    });
  }
  return out;
}

export interface ActionLogItem {
  id: string;
  actionType: string;
  targetType: ModerationTargetType;
  targetId: string;
  reason: string | null;
  notes: string | null;
  actorHandle: string | null;
  createdAt: string;
  target: TargetView | null;
}

// Recent moderation actions, newest first: the audit trail of what was already
// done (dismissed, hidden, redacted, approved, denied), so an admin can revisit
// a resolved item. Target views are resolved once per distinct target.
export async function listRecentActions(): Promise<ActionLogItem[]> {
  const rows = await db
    .select({
      id: moderationActions.id,
      actionType: moderationActions.actionType,
      targetType: moderationActions.targetType,
      targetId: moderationActions.targetId,
      reason: moderationActions.reason,
      notes: moderationActions.notes,
      createdAt: moderationActions.createdAt,
      actorHandle: users.handle,
    })
    .from(moderationActions)
    .leftJoin(users, eq(users.id, moderationActions.actorUserId))
    .orderBy(desc(moderationActions.createdAt))
    .limit(QUEUE_LIMIT);

  const viewCache = new Map<string, TargetView | null>();
  const out: ActionLogItem[] = [];
  for (const r of rows) {
    const key = `${r.targetType}:${r.targetId}`;
    if (!viewCache.has(key)) viewCache.set(key, await resolveTargetView(r.targetType, r.targetId));
    out.push({
      id: r.id,
      actionType: r.actionType,
      targetType: r.targetType,
      targetId: r.targetId,
      reason: r.reason,
      notes: r.notes,
      actorHandle: r.actorHandle,
      createdAt: r.createdAt.toISOString(),
      target: viewCache.get(key) ?? null,
    });
  }
  return out;
}

function notificationBody(text: string, url: string | null): string {
  if (url === null) return text;
  return `${text}

[Open it](${url}){ .md-button .md-button--primary }`;
}

// Closes out every open report on a target and tells each distinct reporter the
// outcome. The reports' status becomes "dismissed" (the closed-out state); the
// real action taken, if any, is recorded separately in moderation_actions, so
// "actioned" vs "no action" is reconstructable for stats despite the shared
// status value.
async function resolveTargetReports(
  tx: Tx,
  targetType: ModerationTargetType,
  targetId: string,
  actorUserId: string,
  outcome: "no_action" | "hidden" | "redacted",
  notes: string,
  url: string | null,
): Promise<void> {
  const closed = await tx
    .update(reports)
    .set({
      status: "dismissed",
      resolvedByUserId: actorUserId,
      resolvedAt: new Date(),
      resolutionNotes: notes.length > 0 ? notes : outcome,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(reports.targetType, targetType),
        eq(reports.targetId, targetId),
        eq(reports.status, "open"),
      ),
    )
    .returning({ reporter: reports.reportedByUserId });

  const reporters = [...new Set(closed.map((c) => c.reporter))];
  if (reporters.length === 0) return;

  const text =
    outcome === "no_action"
      ? "We reviewed a report you filed and decided no action was needed. Thanks for helping keep docolin healthy."
      : "We reviewed a report you filed and took action on the content. Thanks for flagging it.";
  await tx.insert(inboxMessages).values(
    reporters.map((userId) => ({
      userId,
      kind: "report_resolved" as const,
      subject: "Your report was reviewed",
      preview: outcome === "no_action" ? "No action was needed this time." : "Action was taken.",
      bodyMarkdown: notificationBody(text, url),
      linkUrl: url,
      relatedRecordId: targetId,
    })),
  );
}

export type AdminActionResult =
  | { ok: true; purgeUrls?: string[] }
  | { ok: false; reason: "not_found" | "unsupported" | "stale" };

// Computes the current revision token inside an already-locked redaction
// transaction (after `resolveTarget(..., { tx, lockForUpdate: true })` locked
// the parent chain in D -> R -> E order), so a concurrent author edit cannot
// archive unredacted text into public edit history while a stale redaction
// overwrites the newer body.
async function loadLockedRevisionToken(
  tx: Tx,
  targetType: Exclude<ModerationTargetType, "version">,
  targetId: string,
): Promise<string | null> {
  switch (targetType) {
    case "discussion": {
      const r = await tx
        .select({
          bodyText: discussions.bodyText,
          redactedAt: discussions.redactedAt,
          editCount: discussionEditCountSql,
        })
        .from(discussions)
        .where(eq(discussions.id, targetId))
        .limit(1);
      return r[0]
        ? computeRevisionToken({
            bodyText: r[0].bodyText,
            redactedAt: r[0].redactedAt,
            editCount: r[0].editCount,
          })
        : null;
    }
    case "discussion_reply": {
      const r = await tx
        .select({
          bodyText: discussionReplies.bodyText,
          redactedAt: discussionReplies.redactedAt,
          editCount: replyEditCountSql,
        })
        .from(discussionReplies)
        .where(eq(discussionReplies.id, targetId))
        .limit(1);
      return r[0]
        ? computeRevisionToken({
            bodyText: r[0].bodyText,
            redactedAt: r[0].redactedAt,
            editCount: r[0].editCount,
          })
        : null;
    }
    case "discussion_edit": {
      const r = await tx
        .select({
          bodyText: discussionEdits.priorBodyText,
          redactedAt: discussionEdits.redactedAt,
        })
        .from(discussionEdits)
        .where(eq(discussionEdits.id, targetId))
        .limit(1);
      return r[0]
        ? computeRevisionToken({
            bodyText: r[0].bodyText,
            redactedAt: r[0].redactedAt,
          })
        : null;
    }
    case "discussion_reply_edit": {
      const r = await tx
        .select({
          bodyText: discussionReplyEdits.priorBodyText,
          redactedAt: discussionReplyEdits.redactedAt,
        })
        .from(discussionReplyEdits)
        .where(eq(discussionReplyEdits.id, targetId))
        .limit(1);
      return r[0]
        ? computeRevisionToken({
            bodyText: r[0].bodyText,
            redactedAt: r[0].redactedAt,
          })
        : null;
    }
  }
}

// Closes any pending user/org-mod deletion requests on the target inside the
// staff mutation transaction (after the parent-first target lock is held), so a
// pending request can never outlive a direct staff hide, unhide, or redaction.
async function supersedePendingDeletionRequests(
  tx: Tx,
  args: {
    targetType: Exclude<ModerationTargetType, "version">;
    targetId: string;
    actorUserId: string;
    status: "approved" | "denied";
    notes: string;
    defaultNotes: string;
  },
): Promise<void> {
  const now = new Date();
  await tx
    .update(deletionRequests)
    .set({
      status: args.status,
      resolvedByUserId: args.actorUserId,
      resolvedAt: now,
      resolutionNotes: args.notes.length > 0 ? args.notes : args.defaultNotes,
      updatedAt: now,
    })
    .where(
      and(
        eq(deletionRequests.targetType, args.targetType),
        eq(deletionRequests.targetId, args.targetId),
        eq(deletionRequests.status, "pending"),
      ),
    );
}

// Builds the public edge-cache URLs affected when an admin hides, unhides, or
// redacts a discussion target: thread page, discussion list, raw views, and
// edit-history endpoints (including dependent reply edit histories when a
// discussion itself changes visibility). Runs inside the mutation transaction
// using the already-locked ResolvedTarget so concurrent renames cannot slip a
// new slug past the purge and a lookup failure rolls back atomically.
async function moderationPurgeUrls(
  tx: Tx,
  targetType: ModerationTargetType,
  resolved: ResolvedTarget | null,
): Promise<string[]> {
  if (targetType === "version") return [];
  if (resolved?.discussionId === undefined || resolved.discussionId === null) return [];
  const loc = await docoLocation(resolved.docoId, tx);
  const editTargets = await listAffectedEditHistoryTargets(targetType, resolved, tx);
  const urls: string[] = [];
  if (loc !== null && resolved.discussionRef !== undefined) {
    const ref = discussionRef(resolved.discussionRef.number, resolved.discussionRef.title);
    urls.push(
      ...discussionUrls({
        orgSlug: loc.orgSlug,
        projectSlug: loc.projectSlug,
        pathFromProjectRoot: loc.pathFromProjectRoot,
        ref,
      }),
      ...discussionUrls({
        orgSlug: loc.orgSlug,
        projectSlug: loc.projectSlug,
        pathFromProjectRoot: loc.pathFromProjectRoot,
      }),
    );
  }
  for (const target of editTargets) {
    urls.push(discussionEditHistoryUrl(target.kind, target.id));
  }
  return urls;
}

// The reason recorded for an admin action is the most severe reason the target
// was reported for, so the admin never re-picks what reporters already said.
// Falls back to "other" (e.g. a direct hide on something with no open reports).
async function mostSevereOpenReason(
  targetType: ModerationTargetType,
  targetId: string,
): Promise<string> {
  const rows = await db
    .select({ reason: reports.reason })
    .from(reports)
    .where(
      and(
        eq(reports.targetType, targetType),
        eq(reports.targetId, targetId),
        eq(reports.status, "open"),
      ),
    );
  const present = new Set(rows.map((r) => r.reason));
  for (const r of REASON_SEVERITY_ORDER) {
    if (present.has(r)) return r;
  }
  return "other";
}

// Dismiss all open reports on a target with no content action.
export async function dismissReports(args: {
  targetType: ModerationTargetType;
  targetId: string;
  actorUserId: string;
  notes: string;
}): Promise<AdminActionResult> {
  const view = await resolveTargetView(args.targetType, args.targetId);
  if (view === null) return { ok: false, reason: "not_found" };
  await db.transaction(async (tx) => {
    await tx.insert(moderationActions).values({
      actorUserId: args.actorUserId,
      actionType: "dismissed_report",
      targetType: args.targetType,
      targetId: args.targetId,
      notes: args.notes.length > 0 ? args.notes : null,
    });
    await resolveTargetReports(
      tx,
      args.targetType,
      args.targetId,
      args.actorUserId,
      "no_action",
      args.notes,
      view.url,
    );
  });
  return { ok: true };
}

// Hide a target (admin-direct, e.g. acting on reports) and close out its
// reports. Locks the parent discussion chain first (D -> R -> E) so concurrent
// renames serialize against purge-key capture, and supersedes any pending
// user/org-mod deletion requests on the same target so a later denial cannot
// reverse a staff hide. Versions have no hide path yet.
export async function adminHide(args: {
  targetType: ModerationTargetType;
  targetId: string;
  actorUserId: string;
  notes: string;
}): Promise<AdminActionResult> {
  if (args.targetType === "version") return { ok: false, reason: "unsupported" };
  const targetType = args.targetType;
  const view = await resolveTargetView(targetType, args.targetId);
  if (view === null) return { ok: false, reason: "not_found" };
  const reason = await mostSevereOpenReason(targetType, args.targetId);
  return db.transaction(async (tx): Promise<AdminActionResult> => {
    const locked = await resolveTarget(targetType, args.targetId, { tx, lockForUpdate: true });
    if (locked === null) return { ok: false, reason: "not_found" };
    await hideContent(tx, targetType, locked.id, args.actorUserId, reason);
    await supersedePendingDeletionRequests(tx, {
      targetType,
      targetId: locked.id,
      actorUserId: args.actorUserId,
      status: "approved",
      notes: args.notes,
      defaultNotes: "Superseded by staff hide",
    });
    await tx.insert(moderationActions).values({
      actorUserId: args.actorUserId,
      actionType: "hidden",
      targetType,
      targetId: locked.id,
      reason,
      notes: args.notes.length > 0 ? args.notes : null,
    });
    if (view.authorUserId !== null) {
      await tx.insert(inboxMessages).values({
        userId: view.authorUserId,
        kind: "content_hidden",
        subject: "Your content was hidden",
        preview: "It's no longer visible to other readers.",
        bodyMarkdown: notificationBody(
          "Some of your content was hidden by platform staff because it broke our content policy. It's no longer visible to other readers. Reach out to support if you'd like to address the issue.",
          view.url,
        ),
        linkUrl: view.url,
        relatedRecordId: locked.id,
      });
    }
    await resolveTargetReports(
      tx,
      targetType,
      locked.id,
      args.actorUserId,
      "hidden",
      args.notes,
      view.url,
    );
    const purgeUrls = await moderationPurgeUrls(tx, targetType, locked);
    return { ok: true, purgeUrls };
  });
}

// Reverse a hide (the hide was a mistake, or the report didn't warrant it). The
// content reappears, pending deletion requests on the target are superseded as
// denied so they cannot later approve or unhide a newer request, and open
// reports are closed out as no-action.
export async function adminUnhide(args: {
  targetType: ModerationTargetType;
  targetId: string;
  actorUserId: string;
  notes: string;
}): Promise<AdminActionResult> {
  if (args.targetType === "version") return { ok: false, reason: "unsupported" };
  const targetType = args.targetType;
  const view = await resolveTargetView(targetType, args.targetId);
  if (view === null) return { ok: false, reason: "not_found" };
  return db.transaction(async (tx): Promise<AdminActionResult> => {
    const locked = await resolveTarget(targetType, args.targetId, { tx, lockForUpdate: true });
    if (locked === null) return { ok: false, reason: "not_found" };
    await unhideContent(tx, targetType, locked.id);
    await supersedePendingDeletionRequests(tx, {
      targetType,
      targetId: locked.id,
      actorUserId: args.actorUserId,
      status: "denied",
      notes: args.notes,
      defaultNotes: "Superseded by staff unhide",
    });
    await tx.insert(moderationActions).values({
      actorUserId: args.actorUserId,
      actionType: "unhidden",
      targetType,
      targetId: locked.id,
      notes: args.notes.length > 0 ? args.notes : null,
    });
    if (view.authorUserId !== null) {
      await tx.insert(inboxMessages).values({
        userId: view.authorUserId,
        kind: "content_unhidden",
        subject: "Your content is visible again",
        preview: "A hide on your content was reversed.",
        bodyMarkdown: notificationBody(
          "A hide on some of your content was reversed, so it's visible to readers again.",
          view.url,
        ),
        linkUrl: view.url,
        relatedRecordId: locked.id,
      });
    }
    await resolveTargetReports(
      tx,
      targetType,
      locked.id,
      args.actorUserId,
      "no_action",
      args.notes,
      view.url,
    );
    const purgeUrls = await moderationPurgeUrls(tx, targetType, locked);
    return { ok: true, purgeUrls };
  });
}

// Privacy redaction: destroy the original and close out reports. Irreversible.
// Locks the parent chain first (D -> R -> E) via `resolveTarget`, verifies
// `expectedRevision` before writing so a concurrent author edit cannot archive
// unredacted text into public edit history while a stale redaction overwrites
// the newer body, and supersedes pending deletion requests because redaction
// clears any prior hide and makes the scrubbed content visible.
export async function adminRedact(args: {
  targetType: ModerationTargetType;
  targetId: string;
  actorUserId: string;
  // The admin-edited replacement body (offending part scrubbed, rest preserved).
  newBody: string;
  // Revision token from TargetView when staff opened the redaction form.
  expectedRevision: string;
  notes: string;
}): Promise<AdminActionResult> {
  if (args.targetType === "version") return { ok: false, reason: "unsupported" };
  const targetType = args.targetType;
  const view = await resolveTargetView(targetType, args.targetId);
  if (view === null) return { ok: false, reason: "not_found" };
  const reason = await mostSevereOpenReason(targetType, args.targetId);
  return db.transaction(async (tx): Promise<AdminActionResult> => {
    const locked = await resolveTarget(targetType, args.targetId, { tx, lockForUpdate: true });
    if (locked === null) return { ok: false, reason: "not_found" };
    const currentRevision = await loadLockedRevisionToken(tx, targetType, locked.id);
    if (currentRevision === null) return { ok: false, reason: "not_found" };
    if (args.expectedRevision.length === 0 || currentRevision !== args.expectedRevision) {
      return { ok: false, reason: "stale" };
    }
    await redactContent(tx, targetType, locked.id, args.actorUserId, reason, args.newBody);
    await supersedePendingDeletionRequests(tx, {
      targetType,
      targetId: locked.id,
      actorUserId: args.actorUserId,
      status: "denied",
      notes: args.notes,
      defaultNotes: "Superseded by staff redaction",
    });
    // No original content in the audit row, by policy.
    await tx.insert(moderationActions).values({
      actorUserId: args.actorUserId,
      actionType: "redacted",
      targetType,
      targetId: locked.id,
      reason,
      notes: args.notes.length > 0 ? args.notes : null,
    });
    if (view.authorUserId !== null) {
      await tx.insert(inboxMessages).values({
        userId: view.authorUserId,
        kind: "content_redacted",
        subject: "Your content was edited by platform staff",
        preview: "Part of it was edited out; the edited version stays visible.",
        bodyMarkdown: notificationBody(
          "Platform staff edited some of your content to remove a part that broke our content policy. The edited version stays visible to readers, and the original is no longer stored.",
          view.url,
        ),
        linkUrl: view.url,
        relatedRecordId: locked.id,
      });
    }
    await resolveTargetReports(
      tx,
      targetType,
      locked.id,
      args.actorUserId,
      "redacted",
      args.notes,
      view.url,
    );
    const purgeUrls = await moderationPurgeUrls(tx, targetType, locked);
    return { ok: true, purgeUrls };
  });
}

function targetIsCurrentlyHidden(locked: ResolvedTarget): boolean {
  const hide = locked.targetHide;
  const hiddenAt = hide?.hiddenAt ?? null;
  if (hide === undefined || hiddenAt === null) return false;
  return !contentRowIsVisible({ hiddenAt, hiddenUntil: hide.hiddenUntil });
}

const LEGACY_HIDE_TIMESTAMP_SKEW_MS = 60_000;
const LEGACY_OVERLAP_LOOKBACK_MS = 5 * 60_000;

// Verifies that the target's active hide still belongs to this deletion request.
// Post-upgrade filings stamp the exact same `now` onto both
// `deletion_requests.created_at` and the target's `hidden_at`, so they match on
// the fast path with zero extra queries. Pre-upgrade filings used DB
// `defaultNow()` (transaction start) for `deletion_requests.created_at` and
// application `new Date()` for `hidden_at`; for those rows, accept a bounded
// skew window only when requester, reason, and permanent hide state match, no
// other pending or overlap-window deletion request exists for the target, and
// no overlap-window staff hide or later state-changing moderation action ran on
// the target.
async function hideMatchesRequest(
  tx: Tx,
  requestId: string,
  locked: ResolvedTarget,
  req: PendingRequest,
): Promise<boolean> {
  if (!targetIsCurrentlyHidden(locked)) return false;
  const hide = locked.targetHide;
  const hiddenAt = hide?.hiddenAt ?? null;
  if (hide === undefined || hiddenAt === null) return false;
  if (
    hide.hiddenUntil !== null ||
    hide.hiddenByUserId !== req.requestedByUserId ||
    hide.hiddenReason !== req.reason
  ) {
    return false;
  }
  if (hiddenAt.getTime() === req.createdAt.getTime()) return true;
  if (Math.abs(hiddenAt.getTime() - req.createdAt.getTime()) > LEGACY_HIDE_TIMESTAMP_SKEW_MS) {
    return false;
  }
  const overlapFloor = new Date(
    Math.min(req.createdAt.getTime(), hiddenAt.getTime()) - LEGACY_OVERLAP_LOOKBACK_MS,
  );
  const competingReq = await tx
    .select({ id: deletionRequests.id })
    .from(deletionRequests)
    .where(
      and(
        eq(deletionRequests.targetType, req.targetType),
        eq(deletionRequests.targetId, locked.id),
        ne(deletionRequests.id, requestId),
        or(eq(deletionRequests.status, "pending"), gte(deletionRequests.createdAt, overlapFloor)),
      ),
    )
    .limit(1);
  if (competingReq.length > 0) return false;
  const competingAction = await tx
    .select({ id: moderationActions.id })
    .from(moderationActions)
    .where(
      and(
        eq(moderationActions.targetType, req.targetType),
        eq(moderationActions.targetId, locked.id),
        or(
          and(
            eq(moderationActions.actionType, "hidden"),
            gte(moderationActions.createdAt, overlapFloor),
          ),
          and(
            inArray(moderationActions.actionType, [
              "unhidden",
              "redacted",
              "approved_deletion",
              "denied_deletion",
              "hard_deleted",
            ]),
            gte(moderationActions.createdAt, req.createdAt),
          ),
        ),
      ),
    )
    .limit(1);
  return competingAction.length === 0;
}

// Approve a deletion request: the content stays hidden (filing already hid it).
// Locks the target parent-first (matching denyDeletion and staff mutations) and
// verifies the request's hide is still active before confirming removal.
export async function approveDeletion(args: {
  requestId: string;
  actorUserId: string;
  notes: string;
}): Promise<AdminActionResult> {
  const req = await loadPendingRequest(args.requestId);
  if (req === null) return { ok: false, reason: "not_found" };
  const view = await resolveTargetView(req.targetType, req.targetId);
  return db.transaction(async (tx): Promise<AdminActionResult> => {
    if (req.targetType !== "version") {
      const locked = await resolveTarget(req.targetType, req.targetId, {
        tx,
        lockForUpdate: true,
      });
      if (locked === null) return { ok: false, reason: "not_found" };
      if (!(await hideMatchesRequest(tx, args.requestId, locked, req))) {
        await resolveRequest(
          tx,
          args.requestId,
          targetIsCurrentlyHidden(locked) ? "approved" : "denied",
          args.actorUserId,
          "Superseded: target hide no longer matches request",
        );
        return { ok: false, reason: "not_found" };
      }
    }
    const claimed = await resolveRequest(
      tx,
      args.requestId,
      "approved",
      args.actorUserId,
      args.notes,
    );
    if (!claimed) return { ok: false, reason: "not_found" };
    await tx.insert(moderationActions).values({
      actorUserId: args.actorUserId,
      actionType: "approved_deletion",
      targetType: req.targetType,
      targetId: req.targetId,
      relatedRequestId: args.requestId,
      reason: req.reason,
      notes: args.notes.length > 0 ? args.notes : null,
    });
    await tx.insert(inboxMessages).values({
      userId: req.requestedByUserId,
      kind: "deletion_approved",
      subject: "Your deletion request was approved",
      preview: "The content stays removed.",
      bodyMarkdown: notificationBody(
        "Your deletion request was approved. The content stays removed from public view.",
        view?.url ?? null,
      ),
      linkUrl: view?.url ?? null,
      relatedRecordId: args.requestId,
    });
    return { ok: true };
  });
}

// Deny a deletion request: reverse the hide that filing put in place. Locks the
// target row parent-first (matching fileDeletionRequest and staff mutations),
// verifies the target's active hide still belongs to this request, and then
// atomically claims the pending status so a concurrent staff hide, newer
// deletion request, or second reviewer cannot be reversed or double-resolved.
export async function denyDeletion(args: {
  requestId: string;
  actorUserId: string;
  notes: string;
}): Promise<AdminActionResult> {
  const req = await loadPendingRequest(args.requestId);
  if (req === null) return { ok: false, reason: "not_found" };
  const view = await resolveTargetView(req.targetType, req.targetId);
  return db.transaction(async (tx): Promise<AdminActionResult> => {
    let locked: ResolvedTarget | null = null;
    if (req.targetType !== "version") {
      locked = await resolveTarget(req.targetType, req.targetId, { tx, lockForUpdate: true });
      if (locked === null) return { ok: false, reason: "not_found" };
      if (!(await hideMatchesRequest(tx, args.requestId, locked, req))) {
        await resolveRequest(
          tx,
          args.requestId,
          targetIsCurrentlyHidden(locked) ? "approved" : "denied",
          args.actorUserId,
          "Superseded: target hide no longer matches request",
        );
        return { ok: false, reason: "not_found" };
      }
    }
    const claimed = await resolveRequest(
      tx,
      args.requestId,
      "denied",
      args.actorUserId,
      args.notes,
    );
    if (!claimed) return { ok: false, reason: "not_found" };
    await unhideContent(tx, req.targetType, locked?.id ?? req.targetId);
    await tx.insert(moderationActions).values({
      actorUserId: args.actorUserId,
      actionType: "denied_deletion",
      targetType: req.targetType,
      targetId: locked?.id ?? req.targetId,
      relatedRequestId: args.requestId,
      reason: req.reason,
      notes: args.notes.length > 0 ? args.notes : null,
    });
    await tx.insert(inboxMessages).values({
      userId: req.requestedByUserId,
      kind: "deletion_denied",
      subject: "Your deletion request was denied",
      preview: "The content is visible again.",
      bodyMarkdown: notificationBody(
        "Your deletion request was denied, so the content is visible again." +
          (args.notes.length > 0 ? `\n\nReviewer note: ${args.notes}` : ""),
        view?.url ?? null,
      ),
      linkUrl: view?.url ?? null,
      relatedRecordId: args.requestId,
    });
    const purgeUrls = await moderationPurgeUrls(tx, req.targetType, locked);
    return { ok: true, purgeUrls };
  });
}

interface PendingRequest {
  targetType: ModerationTargetType;
  targetId: string;
  reason: string;
  requestedByUserId: string;
  createdAt: Date;
}

async function loadPendingRequest(requestId: string): Promise<PendingRequest | null> {
  if (!isUuid(requestId)) return null;
  const r = await db
    .select({
      targetType: deletionRequests.targetType,
      targetId: deletionRequests.targetId,
      reason: deletionRequests.reason,
      requestedByUserId: deletionRequests.requestedByUserId,
      status: deletionRequests.status,
      createdAt: deletionRequests.createdAt,
    })
    .from(deletionRequests)
    .where(eq(deletionRequests.id, requestId))
    .limit(1);
  if (r.length === 0) return null;
  const row = r[0];
  if (row.status !== "pending") return null;
  return {
    targetType: row.targetType,
    targetId: row.targetId,
    reason: row.reason,
    requestedByUserId: row.requestedByUserId,
    createdAt: row.createdAt,
  };
}

async function resolveRequest(
  tx: Tx,
  requestId: string,
  status: "approved" | "denied",
  actorUserId: string,
  notes: string,
): Promise<boolean> {
  const updated = await tx
    .update(deletionRequests)
    .set({
      status,
      resolvedByUserId: actorUserId,
      resolvedAt: new Date(),
      resolutionNotes: notes.length > 0 ? notes : null,
      updatedAt: new Date(),
    })
    .where(and(eq(deletionRequests.id, requestId), eq(deletionRequests.status, "pending")))
    .returning({ id: deletionRequests.id });
  return updated.length > 0;
}
