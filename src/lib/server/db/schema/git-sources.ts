import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { projects } from "./projects";

// One source per project (enforced by the unique index on project_id).
// Source ownership flows up via the project row, so this table no longer
// carries user/org ownership directly.
export const gitSources = pgTable(
  "git_sources",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().$type<"github" | "gitlab" | "gitea">(),
    repoUrl: text("repo_url").notNull(),
    defaultBranch: text("default_branch").notNull().default("main"),
    // Optional subdirectory inside the repo where docs live (e.g. "docs/").
    // Null = repo root. Surfaced as a form field on project create.
    subpath: text("subpath"),
    // The raw webhook secret (the HMAC-SHA256 key). Despite the column name it is
    // NOT a one-way hash: verifying a forge's push signature needs the same secret
    // the forge holds, so it must round-trip. Shown to the user once on generate.
    // Nullable: projects without a configured webhook rely on polling only.
    webhookSecretHash: text("webhook_secret_hash"),
    // Last time a valid webhook delivery arrived; surfaced in the dashboard as a
    // "last push received" affordance so the user can confirm the webhook is wired.
    webhookLastEventAt: timestamp("webhook_last_event_at", { withTimezone: true }),
    lastSyncedCommit: text("last_synced_commit"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    syncStatus: text("sync_status").notNull().default("idle").$type<"idle" | "syncing" | "error">(),
    syncError: text("sync_error"),
    // Retry schedule, see src/lib/sync/schedule.ts. next_sync_at null is due now,
    // unless paused_at is set.
    nextSyncAt: timestamp("next_sync_at", { withTimezone: true }),
    failingSince: timestamp("failing_since", { withTimezone: true }),
    failureNotifiedAt: timestamp("failure_notified_at", { withTimezone: true }),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    // Enforces the one-source-per-project rule.
    uniqueIndex("git_sources_project_unique").on(t.projectId),
    // A repo can back multiple projects as long as each scopes to a distinct
    // subdirectory (one monorepo, one project per folder; the sync engine filters
    // to each project's subpath). coalesce(subpath, '') folds a null (root)
    // subpath to '' so two root-scoped projects on the same repo still collide.
    uniqueIndex("git_sources_provider_repo_subpath_unique").on(
      t.provider,
      t.repoUrl,
      sql`coalesce(${t.subpath}, '')`,
    ),
    check("git_sources_provider_check", sql`${t.provider} IN ('github', 'gitlab', 'gitea')`),
    check("git_sources_sync_status_check", sql`${t.syncStatus} IN ('idle', 'syncing', 'error')`),
  ],
);
