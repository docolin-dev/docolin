import { and, count, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { db } from "$lib/server/db";
import {
  discussionReplies,
  discussions,
  docos,
  gitSources,
  latestVersions,
  orgs,
  projects,
  stamps,
  versions,
} from "$lib/server/db/schema";
import { listedDocoSelection, toListedDoco, type ListedDoco } from "$lib/server/doco-rows";
import { EXAMPLE_KIND_ROOT } from "$lib/sync/frontmatter-schema";

// The browse feed: what's moving on docolin. "Trending" is built from the only
// usage signals the platform collects, all public and volunteered: stamps
// (someone confirmed a guide worked) and discussion activity. No page views
// exist, by design. Everything here is reader-independent, so the page stays
// one cached payload for everyone; per-reader tuning happens client-side.

const TRENDING_LIMIT = 8;
const FRESH_LIMIT = 6;
// The serendipity pool ships larger than what's shown so the client can swap
// in setup-matched picks without another request (same row count, no shift).
const POOL_LIMIT = 16;
// Below this many active docos the window widens; a "trending" list of one
// reads as a dead site even when that one doco is genuinely moving.
const MIN_TRENDING = 4;

// Stamps say "this worked on a real system" and outweigh conversation;
// threads outweigh replies (starting a discussion is the stronger signal).
const STAMP_WEIGHT = 3;
const THREAD_WEIGHT = 2;
const REPLY_WEIGHT = 1;

export type TrendingWindow = "week" | "month" | "all";

export interface TrendingDoco extends ListedDoco {
  /** Stamps inside the trending window (0 for the all-time fallback). */
  windowStamps: number;
  /** Threads + replies inside the trending window. */
  windowDiscussions: number;
}

export interface BrowseEvent {
  type: "verified" | "discussion";
  docoTitle: string;
  docoHref: string;
  at: string;
}

export interface BrowseFeed {
  trendingWindow: TrendingWindow;
  trending: TrendingDoco[];
  fresh: ListedDoco[];
  /** The three most recent in-window events for the ticker line; empty in the
   *  all-time fallback (a weeks-old "latest event" reads as a tombstone).
   *  Anonymized by construction: no actor is ever selected. */
  events: BrowseEvent[];
  /** Daily-rotating serendipity pool; the client shows a slice, swapping in
   *  setup-matched entries when a local profile exists. */
  pool: ListedDoco[];
}

interface Activity {
  stamps: number;
  threads: number;
  replies: number;
}

export interface ActivityWindowRow {
  kind: "stamp" | "thread" | "reply";
  docoId: string;
  monthCount: number;
  weekCount: number;
}

function score(a: Activity): number {
  return a.stamps * STAMP_WEIGHT + a.threads * THREAD_WEIGHT + a.replies * REPLY_WEIGHT;
}

/** Splits combined 30-day grouped counts (each carrying its filtered 7-day
 *  subcount) into separate week and month activity maps. Only docos with
 *  non-zero activity in a window are inserted into that window's map. */
export function buildActivityMaps(rows: readonly ActivityWindowRow[]): {
  week: Map<string, Activity>;
  month: Map<string, Activity>;
} {
  const week = new Map<string, Activity>();
  const month = new Map<string, Activity>();
  const entry = (map: Map<string, Activity>, id: string): Activity => {
    const existing = map.get(id);
    if (existing !== undefined) return existing;
    const fresh = { stamps: 0, threads: 0, replies: 0 };
    map.set(id, fresh);
    return fresh;
  };
  for (const r of rows) {
    if (r.kind === "stamp") {
      if (r.monthCount > 0) entry(month, r.docoId).stamps = r.monthCount;
      if (r.weekCount > 0) entry(week, r.docoId).stamps = r.weekCount;
    } else if (r.kind === "thread") {
      if (r.monthCount > 0) entry(month, r.docoId).threads = r.monthCount;
      if (r.weekCount > 0) entry(week, r.docoId).threads = r.weekCount;
    } else {
      if (r.monthCount > 0) entry(month, r.docoId).replies = r.monthCount;
      if (r.weekCount > 0) entry(week, r.docoId).replies = r.weekCount;
    }
  }
  return { week, month };
}

/** Drops already-shown doco IDs from an over-fetched candidate slice while
 *  preserving SQL order, capped to `limit`. */
export function excludeByDocoId<T extends { docoId: string }>(
  candidates: readonly T[],
  excluded: ReadonlySet<string>,
  limit: number,
): T[] {
  const out: T[] = [];
  for (const row of candidates) {
    if (out.length >= limit) break;
    if (excluded.has(row.docoId)) continue;
    out.push(row);
  }
  return out;
}

// drizzle's joined-builder type is unnameable, so the return type stays
// inferred; callers chain .where/.orderBy/.limit on it.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function listedRows() {
  return db
    .select(listedDocoSelection)
    .from(latestVersions)
    .innerJoin(
      docos,
      and(
        eq(docos.id, latestVersions.docoId),
        isNull(docos.deletedAt),
        // Example sandbox docos never appear in trending, fresh, the pool, or events.
        sql`NOT (${latestVersions.kind} <@ ${EXAMPLE_KIND_ROOT}::ltree)`,
      ),
    )
    .innerJoin(projects, eq(projects.id, docos.projectId))
    .innerJoin(orgs, eq(orgs.id, projects.ownerOrgId))
    .leftJoin(gitSources, eq(gitSources.projectId, projects.id));
}

const DAY_MS = 24 * 60 * 60 * 1000;
const EVENT_LIMIT = 3;

export async function getBrowseFeed(now: Date = new Date()): Promise<BrowseFeed> {
  const weekSince = new Date(now.getTime() - 7 * DAY_MS);
  const monthSince = new Date(now.getTime() - 30 * DAY_MS);

  // Round trip 1 (4 concurrent queries here + 2 taxonomy queries in
  // browse/+page.server.ts = 6 total, fitting inside the Workers 6-fetch
  // budget): scan 30d + 7d activity across stamps, threads, and replies in
  // one UNION ALL pass while over-fetching fresh, pool, and all-time fallback
  // candidates in parallel. Over-fetching by the maximum number of excluded
  // IDs keeps JS exclusion identical to SQL NOT IN without waiting on trending.
  const [activityRows, freshCandidates, poolCandidates, allTimeRows] = await Promise.all([
    unionAll(
      db
        .select({
          kind: sql<"stamp" | "thread" | "reply">`'stamp'`.as("kind"),
          docoId: versions.docoId,
          monthCount: count(),
          weekCount:
            sql<number>`count(*) filter (where ${gte(stamps.createdAt, weekSince)})`.mapWith(
              Number,
            ),
        })
        .from(stamps)
        .innerJoin(versions, eq(versions.id, stamps.versionId))
        .where(gte(stamps.createdAt, monthSince))
        .groupBy(versions.docoId),
      db
        .select({
          kind: sql<"stamp" | "thread" | "reply">`'thread'`.as("kind"),
          docoId: discussions.docoId,
          monthCount: count(),
          weekCount:
            sql<number>`count(*) filter (where ${gte(discussions.createdAt, weekSince)})`.mapWith(
              Number,
            ),
        })
        .from(discussions)
        .where(and(gte(discussions.createdAt, monthSince), isNull(discussions.hiddenAt)))
        .groupBy(discussions.docoId),
      db
        .select({
          kind: sql<"stamp" | "thread" | "reply">`'reply'`.as("kind"),
          docoId: discussions.docoId,
          monthCount: count(),
          weekCount:
            sql<number>`count(*) filter (where ${gte(discussionReplies.createdAt, weekSince)})`.mapWith(
              Number,
            ),
        })
        .from(discussionReplies)
        .innerJoin(discussions, eq(discussions.id, discussionReplies.discussionId))
        .where(
          and(gte(discussionReplies.createdAt, monthSince), isNull(discussionReplies.hiddenAt)),
        )
        .groupBy(discussions.docoId),
    ),
    listedRows()
      .orderBy(desc(latestVersions.publishedAt))
      .limit(FRESH_LIMIT + TRENDING_LIMIT),
    // Daily-seeded shuffle: stable for the cache window, rotates without
    // tracking anyone. Seeded in SQL so the page never needs Math.random.
    listedRows()
      .orderBy(sql`md5(${latestVersions.docoId}::text || to_char(now(), 'YYYY-MM-DD'))`)
      .limit(POOL_LIMIT + TRENDING_LIMIT + FRESH_LIMIT),
    listedRows()
      .orderBy(
        sql`${latestVersions.verificationRankingScore} DESC NULLS LAST`,
        desc(latestVersions.publishedAt),
      )
      .limit(TRENDING_LIMIT),
  ]);

  // Widen the window honestly instead of padding a quiet week with filler:
  // the UI labels which window it is showing.
  const { week: weekActivity, month: monthActivity } = buildActivityMaps(activityRows);
  let trendingWindow: TrendingWindow = weekActivity.size >= MIN_TRENDING ? "week" : "month";
  const activity = trendingWindow === "week" ? weekActivity : monthActivity;

  let trending: TrendingDoco[] = [];
  let events: BrowseEvent[] = [];

  if (activity.size >= MIN_TRENDING) {
    // Round trip 2 (4 concurrent queries): resolve EVERY active doco before
    // applying the cutoff so unlistable docos do not occupy top slots, and
    // pull the raw in-window ticker events in parallel.
    const ranked = [...activity.entries()].sort((a, b) => score(b[1]) - score(a[1]));
    const since = trendingWindow === "week" ? weekSince : monthSince;
    const [activeRows, recentStamps, recentThreads, recentReplies] = await Promise.all([
      listedRows().where(
        inArray(
          latestVersions.docoId,
          ranked.map(([id]) => id),
        ),
      ),
      db
        .select({ docoId: versions.docoId, at: stamps.createdAt })
        .from(stamps)
        .innerJoin(versions, eq(versions.id, stamps.versionId))
        .where(gte(stamps.createdAt, since))
        .orderBy(desc(stamps.createdAt))
        .limit(EVENT_LIMIT),
      db
        .select({ docoId: discussions.docoId, at: discussions.createdAt })
        .from(discussions)
        .where(and(gte(discussions.createdAt, since), isNull(discussions.hiddenAt)))
        .orderBy(desc(discussions.createdAt))
        .limit(EVENT_LIMIT),
      db
        .select({ docoId: discussions.docoId, at: discussionReplies.createdAt })
        .from(discussionReplies)
        .innerJoin(discussions, eq(discussions.id, discussionReplies.discussionId))
        .where(and(gte(discussionReplies.createdAt, since), isNull(discussionReplies.hiddenAt)))
        .orderBy(desc(discussionReplies.createdAt))
        .limit(EVENT_LIMIT),
    ]);

    const listedById = new Map(activeRows.map((r) => [r.docoId, toListedDoco(r)]));
    for (const [id, a] of ranked) {
      if (trending.length >= TRENDING_LIMIT) break;
      const doco = listedById.get(id);
      // Window activity but no live latest version: drops out of the list.
      if (doco === undefined) continue;
      trending.push({
        ...doco,
        windowStamps: a.stamps,
        windowDiscussions: a.threads + a.replies,
      });
    }

    if (trending.length >= MIN_TRENDING) {
      events = await resolveRecentEvents(
        [
          ...recentStamps.map((r) => ({ type: "verified" as const, docoId: r.docoId, at: r.at })),
          ...recentThreads.map((r) => ({
            type: "discussion" as const,
            docoId: r.docoId,
            at: r.at,
          })),
          ...recentReplies.map((r) => ({
            type: "discussion" as const,
            docoId: r.docoId,
            at: r.at,
          })),
        ],
        listedById,
        activity,
      );
    }
  }

  if (trending.length < MIN_TRENDING) {
    // All-time fallback: the best-verified docos, ranked like search ranks
    // them. Activity chips and recent events don't apply here; the UI labels
    // the window.
    trendingWindow = "all";
    trending = allTimeRows.map((row) => ({
      ...toListedDoco(row),
      windowStamps: 0,
      windowDiscussions: 0,
    }));
    events = [];
  }

  const trendingIds = new Set(trending.map((d) => d.docoId));
  const fresh = excludeByDocoId(freshCandidates, trendingIds, FRESH_LIMIT).map(toListedDoco);

  const shownIds = new Set([...trendingIds, ...fresh.map((d) => d.docoId)]);
  const pool = excludeByDocoId(poolCandidates, shownIds, POOL_LIMIT).map(toListedDoco);

  return { trendingWindow, trending, fresh, pool, events };
}

interface RawEvent {
  type: "verified" | "discussion";
  docoId: string;
  at: Date;
}

// Resolves the top in-window events to their doco title + URL. Almost every
// docoId was already checked in `activeRows` (either present in `listedById`
// or confirmed unlistable because its ID is in `alreadyChecked`); only an
// event created between round trips 1 and 2 falls back to a targeted lookup.
async function resolveRecentEvents(
  raw: RawEvent[],
  listedById: Map<string, ListedDoco>,
  alreadyChecked: ReadonlyMap<string, Activity>,
): Promise<BrowseEvent[]> {
  const merged = raw.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, EVENT_LIMIT);
  if (merged.length === 0) return [];

  const missingIds = [...new Set(merged.map((e) => e.docoId))].filter(
    (id) => !listedById.has(id) && !alreadyChecked.has(id),
  );
  if (missingIds.length > 0) {
    const extra = await listedRows().where(inArray(latestVersions.docoId, missingIds));
    for (const row of extra) {
      listedById.set(row.docoId, toListedDoco(row));
    }
  }

  const events: BrowseEvent[] = [];
  for (const e of merged) {
    const doco = listedById.get(e.docoId);
    if (doco === undefined) continue;
    events.push({
      type: e.type,
      docoTitle: doco.title,
      docoHref: doco.href,
      at: e.at.toISOString(),
    });
  }
  return events;
}
