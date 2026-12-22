import { and, eq, isNull, sql } from "drizzle-orm";
import type { db } from "$lib/server/db";
import { gitSources, inboxMessages, orgs, projects, users } from "$lib/server/db/schema";
import {
  PAUSE_AFTER_DAYS,
  scheduleAfterFailure,
  scheduleAfterSuccess,
  type FailureNotice,
} from "./schedule";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** How a sync ended. */
export type SyncOutcome =
  | {
      status: "synced";
      /** The commit that is now live, or null to keep the recorded one. */
      commit: string | null;
    }
  | { status: "failed"; message: string; retryAfterSeconds?: number };

/** Saves how a sync ended and when the next one runs. After a day of failures, and when
 *  the source gets paused, it also tells the owner. Runs in the transaction that closes
 *  the job, so a source is never left on "syncing" without a job. Returns whether the
 *  sync got paused or left its pause, which changes the note on every page. */
export async function recordSyncOutcome(
  tx: Tx,
  gitSourceId: string,
  outcome: SyncOutcome,
): Promise<boolean> {
  const now = new Date();
  const sources = await tx
    .select({
      projectId: gitSources.projectId,
      failingSince: gitSources.failingSince,
      failureNotifiedAt: gitSources.failureNotifiedAt,
      pausedAt: gitSources.pausedAt,
    })
    .from(gitSources)
    .where(eq(gitSources.id, gitSourceId))
    .for("update");
  if (sources.length === 0) return false;
  const { projectId, ...state } = sources[0];

  if (outcome.status === "synced") {
    await tx
      .update(gitSources)
      .set({
        syncStatus: "idle",
        syncError: null,
        lastSyncedAt: sql`clock_timestamp()`,
        ...(outcome.commit === null ? {} : { lastSyncedCommit: outcome.commit }),
        ...scheduleAfterSuccess(now),
        updatedAt: now,
      })
      .where(eq(gitSources.id, gitSourceId));
    return state.pausedAt !== null;
  }

  const { message, retryAfterSeconds } = outcome;
  const { schedule, notice } = scheduleAfterFailure(state, now, retryAfterSeconds);
  await tx
    .update(gitSources)
    .set({ syncStatus: "error", syncError: message, ...schedule, updatedAt: now })
    .where(eq(gitSources.id, gitSourceId));
  if (notice !== null) {
    await tellOwner(tx, projectId, notice, schedule.failingSince ?? now, message);
  }
  return notice === "paused";
}

async function tellOwner(
  tx: Tx,
  projectId: string,
  notice: FailureNotice,
  failingSince: Date,
  reason: string,
): Promise<void> {
  const owners = await tx
    .select({
      userId: users.id,
      orgSlug: orgs.slug,
      projectSlug: projects.slug,
      projectName: projects.displayName,
    })
    .from(projects)
    .innerJoin(orgs, eq(orgs.id, projects.ownerOrgId))
    .innerJoin(users, eq(users.id, orgs.adminUserId))
    .where(
      and(
        eq(projects.id, projectId),
        isNull(projects.deletedAt),
        isNull(orgs.deletedAt),
        isNull(users.deletedAt),
      ),
    );
  if (owners.length === 0) return;
  const { userId, orgSlug, projectSlug, projectName } = owners[0];
  const linkUrl = `/dashboard/${orgSlug}/${projectSlug}`;
  await tx.insert(inboxMessages).values({
    userId,
    kind: "sync_failure",
    ...failureMessage(notice, {
      project: projectName ?? projectSlug,
      failingSince,
      reason,
      linkUrl,
    }),
    linkUrl,
    relatedRecordId: projectId,
  });
}

const dateFormatter = new Intl.DateTimeFormat("en", { dateStyle: "long", timeZone: "UTC" });

// The body is Markdown, and any org member can name a project. The name stays in the
// subject, which is plain text, so it can't put a link into a message from docolin.
function failureMessage(
  notice: FailureNotice,
  details: { project: string; failingSince: Date; reason: string; linkUrl: string },
): { subject: string; preview: string; bodyMarkdown: string } {
  const { project, reason, linkUrl } = details;
  const since = dateFormatter.format(details.failingSince);
  const button = `[Open the project](${linkUrl}){ .md-button .md-button--primary }`;
  if (notice === "failing") {
    return {
      subject: `${project} isn't syncing`,
      preview: `Syncs have failed since ${since}.`,
      bodyMarkdown: `Syncs have failed since ${since}.

**Reason:** ${reason}

Your docos stay online, and docolin keeps trying.

${button}`,
    };
  }
  return {
    subject: `Sync paused for ${project}`,
    preview: `Syncs have failed for more than ${String(PAUSE_AFTER_DAYS)} days.`,
    bodyMarkdown: `Syncs have failed since ${since}, so docolin stopped trying.

**Reason:** ${reason}

Your docos stay online with a note that they may be out of date. Once the problem is fixed, hit **Refresh** on the project page.

${button}`,
  };
}
