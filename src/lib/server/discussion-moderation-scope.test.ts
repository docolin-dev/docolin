import { afterEach, describe, expect, it, mock } from "bun:test";
import { neonConfig } from "@neondatabase/serverless";
import { isActionFailure, isHttpError, isRedirect } from "@sveltejs/kit";

void mock.module("$env/dynamic/private", () => ({ env: {} }));
void mock.module("$app/environment", () => ({
  browser: false,
  building: false,
  dev: false,
  version: "test-build-1",
}));

const { env } = await import("$lib/server/env");
const { createRequestDb, runWithDb } = await import("./db");
const { isPostgresUuid, isUuid } = await import("$lib/doco-urls");
const {
  editDiscussion,
  editReply,
  getDiscussionEditHistory,
  getDiscussionRef,
  getReplyEditHistory,
  setAnswer,
  setDiscussionStatus,
  setPinned,
} = await import("./discussions");
const { toggleReaction } = await import("./reactions");
const { fileDeletionRequest, listAffectedEditHistoryTargets, submitReport } =
  await import("./moderation");
const { adminHide, adminRedact, adminUnhide, approveDeletion, computeRevisionToken, denyDeletion } =
  await import("./moderation-review");
const { GET: getDiscussionEdits } =
  await import("../../routes/api/discussions/edits/[kind]/[id]/+server");
const { actions: adminModerationActions } =
  await import("../../routes/dashboard/admin/moderation/+page.server");
const { actions: threadActions } =
  await import("../../routes/[org=org]/[project]/[...path]/discussions/[ref]/+page.server");
const { actions: docoActions } =
  await import("../../routes/[org=org]/[project]/[...path]/+page.server");

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const originalFetchFunction = neonConfig.fetchFunction as FetchFn | undefined;
const originalGlobalFetch = globalThis.fetch;
const mutableEnv = env as Record<string, string | undefined>;

afterEach(() => {
  neonConfig.fetchFunction = originalFetchFunction;
  globalThis.fetch = originalGlobalFetch;
  delete mutableEnv.CLOUDFLARE_ZONE_ID;
  delete mutableEnv.CLOUDFLARE_CACHE_PURGE_TOKEN;
});

interface PgField {
  name: string;
  dataTypeID: number;
}

const PG_BOOL = 16;
const PG_INT4 = 23;
const PG_TEXT = 25;
const PG_FLOAT8 = 701;
const PG_TEXT_ARRAY = 1009;
const PG_TIMESTAMPTZ = 1184;
const PG_JSONB = 3802;

function neonJson(rows: unknown[][], fields: PgField[], command = "SELECT"): Response {
  return new Response(
    JSON.stringify({
      fields,
      rows,
      rowCount: rows.length,
      command,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

interface RecordedQuery {
  query: string;
  params: unknown[];
  inTx?: boolean;
}

function parseNeonBody(init?: RequestInit): RecordedQuery {
  const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
    query?: string;
    params?: unknown[];
  };
  return { query: body.query ?? "", params: body.params ?? [] };
}

interface TxTracker {
  inTx: boolean;
  commits: number;
  rollbacks: number;
}

function withTrackedTransactions<T extends object>(db: T): { db: T; tx: TxTracker } {
  const tx: TxTracker = { inTx: false, commits: 0, rollbacks: 0 };
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async <R>(fn: (txHandle: T) => Promise<R>): Promise<R> => {
          tx.inTx = true;
          try {
            const res = await fn(target);
            tx.commits += 1;
            return res;
          } catch (err) {
            tx.rollbacks += 1;
            throw err;
          } finally {
            tx.inTx = false;
          }
        };
      }
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
  return { db: wrapped, tx };
}

function setupPurgeCapture(): {
  purgedUrls: string[];
  platform: { context: { waitUntil: (p: Promise<unknown>) => void } };
  flush: () => Promise<void>;
} {
  mutableEnv.CLOUDFLARE_ZONE_ID = "zone-test";
  mutableEnv.CLOUDFLARE_CACHE_PURGE_TOKEN = "token-test";
  const purgedUrls: string[] = [];
  const pending: Promise<unknown>[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/purge_cache")) {
      const payload = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        files?: string[];
      };
      if (payload.files) purgedUrls.push(...payload.files);
      return Promise.resolve(new Response(JSON.stringify({ success: true }), { status: 200 }));
    }
    return originalGlobalFetch(input, init);
  }) as unknown as typeof fetch;

  return {
    purgedUrls,
    platform: {
      context: {
        waitUntil: (p: Promise<unknown>) => {
          pending.push(p);
        },
      },
    },
    flush: async () => {
      await Promise.all(pending);
    },
  };
}

function formRequest(fields: Record<string, string>): Request {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    form.set(key, value);
  }
  return new Request("https://docolin.com/action", { method: "POST", body: form });
}

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const OWNER_ADMIN_ID = "00000000-0000-4000-8000-000000000002";
const USER_A_ID = "00000000-0000-4000-8000-000000000003";
const USER_B_ID = "00000000-0000-4000-8000-000000000004";
const PROJECT_ID = "00000000-0000-4000-8000-000000000010";
const GIT_SOURCE_ID = "00000000-0000-4000-8000-000000000011";
const DOCO_A_ID = "00000000-0000-4000-8000-000000000020";
const VERSION_A1_ID = "00000000-0000-4000-8000-000000000030";
const VERSION_A2_ID = "00000000-0000-4000-8000-000000000031";
const VERSION_B1_ID = "00000000-0000-4000-8000-000000000032";
const DISC_A_ID = "00000000-0000-4000-8000-000000000090";
const DISC_B_ID = "00000000-0000-4000-8000-000000000091";
const REPLY_A1_ID = "00000000-0000-4000-8000-0000000000a1";
const REPLY_A2_ID = "00000000-0000-4000-8000-0000000000a2";
const REPLY_B1_ID = "00000000-0000-4000-8000-0000000000b1";
const EDIT_A1_ID = "00000000-0000-4000-8000-0000000000c0";
const EDIT_B1_ID = "00000000-0000-4000-8000-0000000000c1";
const REPLY_EDIT_A1_ID = "00000000-0000-4000-8000-0000000000d0";
const REPLY_EDIT_B1_ID = "00000000-0000-4000-8000-0000000000d1";
const REQUEST_ID = "00000000-0000-4000-8000-0000000000e1";
const STAMP_ID = "00000000-0000-4000-8000-0000000000f1";

const EDIT_HISTORY_FIELDS: PgField[] = [
  { name: "id", dataTypeID: PG_TEXT },
  { name: "prior_body_text", dataTypeID: PG_TEXT },
  { name: "edited_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "is_redacted", dataTypeID: PG_BOOL },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
];

const RESOLVE_DISC_FIELDS: PgField[] = [
  { name: "id", dataTypeID: PG_TEXT },
  { name: "doco_id", dataTypeID: PG_TEXT },
  { name: "number", dataTypeID: PG_INT4 },
  { name: "title", dataTypeID: PG_TEXT },
  { name: "created_by_user_id", dataTypeID: PG_TEXT },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
];

const RESOLVE_REPLY_FIELDS: PgField[] = [
  { name: "id", dataTypeID: PG_TEXT },
  { name: "doco_id", dataTypeID: PG_TEXT },
  { name: "discussion_id", dataTypeID: PG_TEXT },
  { name: "number", dataTypeID: PG_INT4 },
  { name: "title", dataTypeID: PG_TEXT },
  { name: "created_by_user_id", dataTypeID: PG_TEXT },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
];

const RESOLVE_DISC_EDIT_FIELDS: PgField[] = [
  { name: "id", dataTypeID: PG_TEXT },
  { name: "doco_id", dataTypeID: PG_TEXT },
  { name: "number", dataTypeID: PG_INT4 },
  { name: "title", dataTypeID: PG_TEXT },
  { name: "edited_by_user_id", dataTypeID: PG_TEXT },
  { name: "discussion_id", dataTypeID: PG_TEXT },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
];

const RESOLVE_REPLY_EDIT_FIELDS: PgField[] = [
  { name: "id", dataTypeID: PG_TEXT },
  { name: "doco_id", dataTypeID: PG_TEXT },
  { name: "discussion_id", dataTypeID: PG_TEXT },
  { name: "number", dataTypeID: PG_INT4 },
  { name: "title", dataTypeID: PG_TEXT },
  { name: "edited_by_user_id", dataTypeID: PG_TEXT },
  { name: "discussion_reply_id", dataTypeID: PG_TEXT },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
];

const PROJECT_DOCO_FIELDS: PgField[] = [
  { name: "org_slug", dataTypeID: PG_TEXT },
  { name: "org_display_name", dataTypeID: PG_TEXT },
  { name: "owner_org_id", dataTypeID: PG_TEXT },
  { name: "owner_org_admin_user_id", dataTypeID: PG_TEXT },
  { name: "project_id", dataTypeID: PG_TEXT },
  { name: "project_slug", dataTypeID: PG_TEXT },
  { name: "project_display_name", dataTypeID: PG_TEXT },
  { name: "git_source_id", dataTypeID: PG_TEXT },
  { name: "subpath", dataTypeID: PG_TEXT },
  { name: "repo_url", dataTypeID: PG_TEXT },
  { name: "default_branch", dataTypeID: PG_TEXT },
  { name: "doco_id", dataTypeID: PG_TEXT },
  { name: "path_in_source", dataTypeID: PG_TEXT },
  { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "latest_published_version_id", dataTypeID: PG_TEXT },
];

function makeProjectDocoRow(
  docoId: string,
  pathInSource: string,
  latestVersionId: string,
): unknown[] {
  return [
    "docolin",
    "Docolin",
    ORG_ID,
    OWNER_ADMIN_ID,
    PROJECT_ID,
    "docolin",
    "Docolin",
    GIT_SOURCE_ID,
    "docs",
    "https://github.com/docolin-dev/docolin",
    "main",
    docoId,
    pathInSource,
    null,
    latestVersionId,
  ];
}

const DOCO_VERSION_FIELDS: PgField[] = [
  { name: "org_slug", dataTypeID: PG_TEXT },
  { name: "org_display_name", dataTypeID: PG_TEXT },
  { name: "project_slug", dataTypeID: PG_TEXT },
  { name: "project_display_name", dataTypeID: PG_TEXT },
  { name: "git_source_id", dataTypeID: PG_TEXT },
  { name: "subpath", dataTypeID: PG_TEXT },
  { name: "repo_url", dataTypeID: PG_TEXT },
  { name: "default_branch", dataTypeID: PG_TEXT },
  { name: "last_synced_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "paused_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "matched_doco_id", dataTypeID: PG_TEXT },
  { name: "path_in_source", dataTypeID: PG_TEXT },
  { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "matching_doco_count", dataTypeID: PG_INT4 },
  { name: "id", dataTypeID: PG_TEXT },
  { name: "version_number", dataTypeID: PG_INT4 },
  { name: "commit_sha", dataTypeID: PG_TEXT },
  { name: "version_tag", dataTypeID: PG_TEXT },
  { name: "title", dataTypeID: PG_TEXT },
  { name: "description", dataTypeID: PG_TEXT },
  { name: "kind", dataTypeID: PG_TEXT },
  { name: "type", dataTypeID: PG_TEXT },
  { name: "status", dataTypeID: PG_TEXT },
  { name: "difficulty", dataTypeID: PG_TEXT },
  { name: "time_estimate_min_minutes", dataTypeID: PG_INT4 },
  { name: "time_estimate_max_minutes", dataTypeID: PG_INT4 },
  { name: "language", dataTypeID: PG_TEXT },
  { name: "applies_to", dataTypeID: PG_TEXT_ARRAY },
  { name: "aliases", dataTypeID: PG_TEXT_ARRAY },
  { name: "references", dataTypeID: PG_TEXT_ARRAY },
  { name: "superseded_by", dataTypeID: PG_TEXT },
  { name: "body_text", dataTypeID: PG_TEXT },
  { name: "frontmatter_extra", dataTypeID: PG_JSONB },
  { name: "prev_link", dataTypeID: PG_TEXT },
  { name: "next_link", dataTypeID: PG_TEXT },
  { name: "sitemap", dataTypeID: PG_JSONB },
  { name: "authors", dataTypeID: PG_JSONB },
  { name: "verification_stamp_count", dataTypeID: PG_INT4 },
  { name: "verification_score", dataTypeID: PG_FLOAT8 },
  { name: "verification_last_confirmed_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "published_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "is_latest", dataTypeID: PG_BOOL },
];

function makeDocoVersionRow(
  docoId: string,
  versionId: string,
  pathInSource: string,
  num: number,
  tag = `v${String(num)}.0`,
): unknown[] {
  return [
    "docolin",
    "Docolin",
    "docolin",
    "Docolin",
    GIT_SOURCE_ID,
    "docs",
    "https://github.com/docolin-dev/docolin",
    "main",
    null,
    null,
    docoId,
    pathInSource,
    null,
    1,
    versionId,
    num,
    "a".repeat(40),
    tag,
    "Intro",
    "Description",
    "tools.docolin",
    "guide",
    "stable",
    null,
    null,
    null,
    "en",
    [],
    [],
    [],
    null,
    "Hello",
    null,
    null,
    null,
    null,
    null,
    0,
    null,
    null,
    "2026-05-01T00:00:00.000Z",
    true,
  ];
}

const DISC_UPDATED_AT = new Date("2026-05-01T00:00:00.000Z");

const LOCKED_DISC_FIELDS = [
  { name: "id", dataTypeID: PG_TEXT },
  { name: "doco_id", dataTypeID: PG_TEXT },
  { name: "number", dataTypeID: PG_INT4 },
  { name: "title", dataTypeID: PG_TEXT },
  { name: "created_by_user_id", dataTypeID: PG_TEXT },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_by_user_id", dataTypeID: PG_TEXT },
  { name: "hidden_reason", dataTypeID: PG_TEXT },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
];

const LOCKED_REPLY_FIELDS = [
  { name: "id", dataTypeID: PG_TEXT },
  { name: "discussion_id", dataTypeID: PG_TEXT },
  { name: "created_by_user_id", dataTypeID: PG_TEXT },
  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
  { name: "hidden_by_user_id", dataTypeID: PG_TEXT },
  { name: "hidden_reason", dataTypeID: PG_TEXT },
  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
];

function isStrictClaimQuery(q: RecordedQuery, expectedRequestId: string): boolean {
  const match =
    /where \("deletion_requests"\."id" = \$(\d+) and "deletion_requests"\."status" = \$(\d+)\) returning "id"/.exec(
      q.query,
    );
  if (!match) return false;
  const idIdx = Number(match[1]) - 1;
  const statusIdx = Number(match[2]) - 1;
  return q.params[idIdx] === expectedRequestId && q.params[statusIdx] === "pending";
}

function setupAdminDiscussionMock(options: {
  includePendingRequest: boolean;
  failRepliesQuery?: boolean;
  txTracker?: TxTracker;
  recordedQueries?: RecordedQuery[];
}): void {
  neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
    const parsed = parseNeonBody(init);
    parsed.inTx = options.txTracker?.inTx ?? false;
    options.recordedQueries?.push(parsed);
    const { query } = parsed;

    if (options.includePendingRequest && query.includes('from "deletion_requests"')) {
      return Promise.resolve(
        neonJson(
          [["discussion", DISC_A_ID, "spam", USER_B_ID, "pending", DISC_UPDATED_AT.toISOString()]],
          [
            { name: "target_type", dataTypeID: PG_TEXT },
            { name: "target_id", dataTypeID: PG_TEXT },
            { name: "reason", dataTypeID: PG_TEXT },
            { name: "requested_by_user_id", dataTypeID: PG_TEXT },
            { name: "status", dataTypeID: PG_TEXT },
            { name: "created_at", dataTypeID: PG_TIMESTAMPTZ },
          ],
        ),
      );
    }
    if (options.includePendingRequest && isStrictClaimQuery(parsed, REQUEST_ID)) {
      return Promise.resolve(
        neonJson([[REQUEST_ID]], [{ name: "id", dataTypeID: PG_TEXT }], "UPDATE"),
      );
    }
    if (query.includes('from "discussions"') && query.includes('inner join "users"')) {
      return Promise.resolve(
        neonJson(
          [
            [
              DOCO_A_ID,
              7,
              "Broken link",
              "body",
              null,
              0,
              false,
              options.includePendingRequest ? DISC_UPDATED_AT.toISOString() : null,
              USER_A_ID,
              "alice",
              "Alice",
              null,
            ],
          ],
          [
            { name: "doco_id", dataTypeID: PG_TEXT },
            { name: "number", dataTypeID: PG_INT4 },
            { name: "title", dataTypeID: PG_TEXT },
            { name: "body_text", dataTypeID: PG_TEXT },
            { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "edit_count", dataTypeID: PG_INT4 },
            { name: "is_redacted", dataTypeID: PG_BOOL },
            { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "created_by_user_id", dataTypeID: PG_TEXT },
            { name: "handle", dataTypeID: PG_TEXT },
            { name: "display_name", dataTypeID: PG_TEXT },
            { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
          ],
        ),
      );
    }
    if (
      query.includes('select "body_text", "redacted_at"') &&
      query.includes('from "discussions"')
    ) {
      return Promise.resolve(
        neonJson(
          [["body", null, 0]],
          [
            { name: "body_text", dataTypeID: PG_TEXT },
            { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
            { name: "edit_count", dataTypeID: PG_INT4 },
          ],
        ),
      );
    }
    if (query.includes('from "docos"')) {
      return Promise.resolve(
        neonJson(
          [["docolin", "docolin", "docs/intro.md", "docs"]],
          [
            { name: "slug", dataTypeID: PG_TEXT },
            { name: "slug", dataTypeID: PG_TEXT },
            { name: "path_in_source", dataTypeID: PG_TEXT },
            { name: "subpath", dataTypeID: PG_TEXT },
          ],
        ),
      );
    }
    if (query.includes('from "reports"')) {
      return Promise.resolve(neonJson([], [{ name: "reason", dataTypeID: PG_TEXT }]));
    }
    if (query.includes('from "discussion_replies"')) {
      if (options.failRepliesQuery) {
        return Promise.reject(new Error("simulated neon read failure"));
      }
      if (
        query.includes('"discussion_replies"."discussion_id" = $1') &&
        parsed.params[0] === DISC_A_ID
      ) {
        return Promise.resolve(
          neonJson([[REPLY_A1_ID], [REPLY_A2_ID]], [{ name: "id", dataTypeID: PG_TEXT }]),
        );
      }
      return Promise.resolve(neonJson([], [{ name: "id", dataTypeID: PG_TEXT }]));
    }
    if (
      query.includes('"hidden_by_user_id", "hidden_reason", "hidden_until" from "discussions"') &&
      query.includes("for no key update")
    ) {
      return Promise.resolve(
        neonJson(
          [
            [
              DISC_A_ID,
              DOCO_A_ID,
              7,
              "Broken link",
              USER_A_ID,
              options.includePendingRequest ? DISC_UPDATED_AT.toISOString() : null,
              options.includePendingRequest ? USER_B_ID : null,
              options.includePendingRequest ? "spam" : null,
              null,
            ],
          ],
          LOCKED_DISC_FIELDS,
        ),
      );
    }
    if (
      query.includes(
        'select "id", "doco_id", "number", "title", "created_by_user_id", "hidden_at", "hidden_until" from "discussions"',
      )
    ) {
      return Promise.resolve(
        neonJson(
          [[DISC_A_ID, DOCO_A_ID, 7, "Broken link", USER_A_ID, null, null]],
          RESOLVE_DISC_FIELDS,
        ),
      );
    }
    if (query.startsWith("update ") || query.startsWith("insert ")) {
      return Promise.resolve(neonJson([], [], "UPDATE"));
    }
    return Promise.resolve(neonJson([], []));
  };
}

describe("UUID validators and edit-history endpoint parameter validation", () => {
  it("validates hyphenated isUuid and 32/36-char isPostgresUuid", () => {
    expect(isUuid(REPLY_A1_ID)).toBe(true);
    expect(isUuid(REPLY_A1_ID.toUpperCase())).toBe(true);
    expect(isUuid("000000000000400080000000000000a1")).toBe(false);
    expect(isUuid("not-a-uuid")).toBe(false);
    expect(isUuid("")).toBe(false);

    expect(isPostgresUuid(REPLY_A1_ID)).toBe(true);
    expect(isPostgresUuid(REPLY_A1_ID.toUpperCase())).toBe(true);
    expect(isPostgresUuid("000000000000400080000000000000a1")).toBe(true);
    expect(isPostgresUuid("000000000000400080000000000000A1")).toBe(true);
    expect(isPostgresUuid("not-a-uuid")).toBe(false);
    expect(isPostgresUuid("000000000000400080000000000000g1")).toBe(false);
    expect(isPostgresUuid("")).toBe(false);
  });

  it("404s malformed IDs on GET /api/discussions/edits/[kind]/[id] with zero DB queries and keeps 32-hex private, no-store", async () => {
    const queries: RecordedQuery[] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      queries.push(parseNeonBody(init));
      return Promise.resolve(neonJson([[null, null, null, null, null, null]], EDIT_HISTORY_FIELDS));
    };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    let badReplyErr: unknown;
    let badDiscErr: unknown;
    let badHeaderCalls = 0;
    let unhyphenatedCache: string | undefined;
    await runWithDb(handle.db, async () => {
      try {
        await getDiscussionEdits({
          params: { kind: "reply", id: "not-a-uuid" },
          url: new URL("https://docolin.com/api/discussions/edits/reply/not-a-uuid"),
          setHeaders: () => {
            badHeaderCalls += 1;
          },
        } as never);
      } catch (err) {
        badReplyErr = err;
      }

      try {
        await getDiscussionEdits({
          params: { kind: "discussion", id: "xyz" },
          url: new URL("https://docolin.com/api/discussions/edits/discussion/xyz"),
          setHeaders: () => {
            badHeaderCalls += 1;
          },
        } as never);
      } catch (err) {
        badDiscErr = err;
      }

      expect(queries).toHaveLength(0);
      expect(badHeaderCalls).toBe(0);

      const unhyphenated = "000000000000400080000000000000a1";
      const res = await getDiscussionEdits({
        params: { kind: "reply", id: unhyphenated },
        url: new URL(`https://docolin.com/api/discussions/edits/reply/${unhyphenated}`),
        setHeaders: (headers: Record<string, string>) => {
          unhyphenatedCache = headers["cache-control"];
        },
      } as never);
      expect(res.status).toBe(200);
    });
    await handle.close();

    expect(isHttpError(badReplyErr, 404)).toBe(true);
    expect(isHttpError(badDiscErr, 404)).toBe(true);
    expect(unhyphenatedCache).toBe("private, no-store");
    expect(queries).toHaveLength(1);
  });
});

describe("single-snapshot edit history visibility and dependent cache invalidation", () => {
  it("reads parent discussion, reply visibility, and edits in one LEFT JOIN statement (distinguishing hidden, empty, and edited states)", async () => {
    const state = {
      parentHidden: true,
      replyHidden: false,
      edits: [] as unknown[][],
    };
    const queries: RecordedQuery[] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      queries.push(q);
      // Verify AND-combined visibility predicates on both discussions and replies in a single query.
      const hasAndVisibility =
        q.query.includes('inner join "discussions"') &&
        q.query.includes('left join "discussion_reply_edits"') &&
        /where \("discussion_replies"\."id" = \$1 and \("discussions"\."hidden_at" is null or .+\) and \("discussion_replies"\."hidden_at" is null or .+\)\)/.test(
          q.query,
        );
      if (!hasAndVisibility) {
        return Promise.resolve(neonJson([], EDIT_HISTORY_FIELDS));
      }
      if (state.parentHidden || state.replyHidden) {
        return Promise.resolve(neonJson([], EDIT_HISTORY_FIELDS));
      }
      if (state.edits.length === 0) {
        return Promise.resolve(
          neonJson([[null, null, null, null, null, null]], EDIT_HISTORY_FIELDS),
        );
      }
      return Promise.resolve(neonJson(state.edits, EDIT_HISTORY_FIELDS));
    };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      // 1. Parent discussion hidden -> 404, 1 query, no cache header.
      let caught: unknown;
      let cacheControl: string | undefined;
      try {
        await getDiscussionEdits({
          params: { kind: "reply", id: REPLY_A1_ID },
          url: new URL(`https://docolin.com/api/discussions/edits/reply/${REPLY_A1_ID}`),
          setHeaders: (headers: Record<string, string>) => {
            cacheControl = headers["cache-control"];
          },
        } as never);
      } catch (err) {
        caught = err;
      }
      expect(isHttpError(caught, 404)).toBe(true);
      expect(cacheControl).toBeUndefined();
      expect(queries).toHaveLength(1);

      // 2. Parent visible, reply visible, zero edits -> 200 [], 1 query.
      state.parentHidden = false;
      const emptyRes = await getDiscussionEdits({
        params: { kind: "reply", id: REPLY_A1_ID },
        url: new URL(`https://docolin.com/api/discussions/edits/reply/${REPLY_A1_ID}`),
        setHeaders: (headers: Record<string, string>) => {
          cacheControl = headers["cache-control"];
        },
      } as never);
      expect(emptyRes.status).toBe(200);
      expect(cacheControl).toContain("public,");
      expect(await emptyRes.json()).toEqual({ versions: [] });
      expect(queries).toHaveLength(2);

      // 3. Parent visible, reply visible, one edit -> 200 with version, 1 query.
      state.edits = [
        [REPLY_EDIT_A1_ID, "prior reply body", "2026-05-01T00:00:00.000Z", false, null, null],
      ];
      const editedRes = await getDiscussionEdits({
        params: { kind: "reply", id: REPLY_A1_ID },
        url: new URL(`https://docolin.com/api/discussions/edits/reply/${REPLY_A1_ID}`),
        setHeaders: (headers: Record<string, string>) => {
          cacheControl = headers["cache-control"];
        },
      } as never);
      expect(editedRes.status).toBe(200);
      const body = (await editedRes.json()) as {
        versions: { id: string; bodySource: string; removed: boolean }[];
      };
      expect(body.versions).toHaveLength(1);
      expect(body.versions[0]?.id).toBe(REPLY_EDIT_A1_ID);
      expect(body.versions[0]?.bodySource).toBe("prior reply body");
      expect(queries).toHaveLength(3);

      // 4. Reply hidden while parent visible -> null (404), 1 query.
      state.replyHidden = true;
      expect(await getReplyEditHistory(REPLY_A1_ID)).toBeNull();
      expect(queries).toHaveLength(4);
    });
    await handle.close();
  });

  it("reads discussion visibility and edits in one LEFT JOIN statement with exact AND grouping", async () => {
    const state = { hidden: true };
    const queries: RecordedQuery[] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      queries.push(q);
      const hasExactFilter =
        q.query.includes('from "discussions" left join "discussion_edits"') &&
        q.query.includes(
          'where ("discussions"."id" = $1 and ("discussions"."hidden_at" is null or "discussions"."hidden_until" is not null and "discussions"."hidden_until" <= now()))',
        ) &&
        q.params[0] === DISC_A_ID;
      if (!hasExactFilter || state.hidden) {
        return Promise.resolve(neonJson([], EDIT_HISTORY_FIELDS));
      }
      return Promise.resolve(
        neonJson(
          [[EDIT_A1_ID, "prior disc body", "2026-05-01T00:00:00.000Z", false, null, null]],
          EDIT_HISTORY_FIELDS,
        ),
      );
    };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      expect(await getDiscussionEditHistory(DISC_A_ID)).toBeNull();
      state.hidden = false;
      const versions = await getDiscussionEditHistory(DISC_A_ID);
      expect(versions).toHaveLength(1);
      expect(versions?.[0]?.bodySource).toBe("prior disc body");
    });
    await handle.close();

    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q.query).toContain('left join "discussion_edits"');
      expect(q.query).toContain(
        'where ("discussions"."id" = $1 and ("discussions"."hidden_at" is null or "discussions"."hidden_until" is not null and "discussions"."hidden_until" <= now()))',
      );
      expect(q.params).toEqual([DISC_A_ID]);
    }
  });

  it("filters listAffectedEditHistoryTargets by discussion_replies.discussion_id = $1 with exact params", async () => {
    const queries: RecordedQuery[] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      queries.push(q);
      if (
        q.query.includes('from "discussion_replies"') &&
        q.query.includes('"discussion_replies"."discussion_id" = $1') &&
        q.params[0] === DISC_A_ID
      ) {
        return Promise.resolve(
          neonJson([[REPLY_A1_ID], [REPLY_A2_ID]], [{ name: "id", dataTypeID: PG_TEXT }]),
        );
      }
      return Promise.resolve(neonJson([], [{ name: "id", dataTypeID: PG_TEXT }]));
    };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const targets = await runWithDb(handle.db, () =>
      listAffectedEditHistoryTargets("discussion", {
        id: DISC_A_ID,
        editHistoryTarget: { kind: "discussion", id: DISC_A_ID },
      }),
    );
    await handle.close();

    expect(queries).toHaveLength(1);
    expect(queries[0]?.query).toContain('"discussion_replies"."discussion_id" = $1');
    expect(queries[0]?.params).toEqual([DISC_A_ID]);
    expect(targets).toEqual([
      { kind: "discussion", id: DISC_A_ID },
      { kind: "reply", id: REPLY_A1_ID },
      { kind: "reply", id: REPLY_A2_ID },
    ]);
  });

  it("resolves purgeUrls inside the transaction for adminHide/adminUnhide/adminRedact/denyDeletion and rolls back on lookup failure", async () => {
    const expectedRevision = await computeRevisionToken({
      bodyText: "body",
      redactedAt: null,
      editCount: 0,
    });
    const expectedEditUrls = [
      `https://docolin.com/api/discussions/edits/discussion/${DISC_A_ID}`,
      `https://docolin.com/api/discussions/edits/reply/${REPLY_A1_ID}`,
      `https://docolin.com/api/discussions/edits/reply/${REPLY_A2_ID}`,
    ];

    for (const entry of [
      {
        pending: false,
        run: () =>
          adminHide({
            targetType: "discussion",
            targetId: DISC_A_ID,
            actorUserId: OWNER_ADMIN_ID,
            notes: "",
          }),
      },
      {
        pending: false,
        run: () =>
          adminUnhide({
            targetType: "discussion",
            targetId: DISC_A_ID,
            actorUserId: OWNER_ADMIN_ID,
            notes: "",
          }),
      },
      {
        pending: false,
        run: () =>
          adminRedact({
            targetType: "discussion",
            targetId: DISC_A_ID,
            actorUserId: OWNER_ADMIN_ID,
            newBody: "[redacted]",
            expectedRevision,
            notes: "",
          }),
      },
      {
        pending: true,
        run: () =>
          denyDeletion({ requestId: REQUEST_ID, actorUserId: OWNER_ADMIN_ID, notes: "ok" }),
      },
    ]) {
      const queries: RecordedQuery[] = [];
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      const { db: txDb, tx } = withTrackedTransactions(handle.db);
      setupAdminDiscussionMock({
        includePendingRequest: entry.pending,
        txTracker: tx,
        recordedQueries: queries,
      });
      const res = await runWithDb(txDb, entry.run);
      await handle.close();

      expect(res.ok).toBe(true);
      expect(tx.commits).toBe(1);
      expect(tx.rollbacks).toBe(0);
      // Reply lookup for purge keys must run inside the transaction, never post-commit.
      const replyLookup = queries.find((q) => q.query.includes('from "discussion_replies"'));
      expect(replyLookup?.inTx).toBe(true);
      expect(replyLookup?.params).toEqual([DISC_A_ID]);
      // Zero queries after the last in-transaction query.
      const lastInTxIdx = queries.map((q) => q.inTx).lastIndexOf(true);
      expect(lastInTxIdx).toBe(queries.length - 1);

      if (res.ok) {
        for (const u of expectedEditUrls) {
          expect(res.purgeUrls).toContain(u);
        }
        expect(res.purgeUrls).toContain(
          "https://docolin.com/docolin/docolin/intro/discussions/7-broken-link",
        );
        expect(res.purgeUrls).toContain("https://docolin.com/docolin/docolin/intro/discussions");
      }
    }

    // Simulated lookup failure inside adminHide rolls back the transaction (never commits without purging).
    const failHandle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const { db: failDb, tx: failTx } = withTrackedTransactions(failHandle.db);
    setupAdminDiscussionMock({
      includePendingRequest: false,
      failRepliesQuery: true,
      txTracker: failTx,
    });
    let threw = false;
    try {
      await runWithDb(failDb, () =>
        adminHide({
          targetType: "discussion",
          targetId: DISC_A_ID,
          actorUserId: OWNER_ADMIN_ID,
          notes: "",
        }),
      );
    } catch {
      threw = true;
    }
    await failHandle.close();
    expect(threw).toBe(true);
    expect(failTx.commits).toBe(0);
    expect(failTx.rollbacks).toBe(1);
  });

  it("wires admin moderation route actions (hide, unhide, redact, deny) to schedulePurge and rejects non-UUIDs with zero DB queries", async () => {
    const expectedRevision = await computeRevisionToken({
      bodyText: "body",
      redactedAt: null,
      editCount: 0,
    });
    const adminLocals = { dbUser: { id: OWNER_ADMIN_ID, isPlatformAdmin: true } };
    const routeCases = [
      {
        pending: false,
        invoke: (platform: unknown) =>
          adminModerationActions.hide({
            request: formRequest({ targetType: "discussion", targetId: DISC_A_ID, notes: "" }),
            locals: adminLocals,
            platform,
          } as never),
      },
      {
        pending: false,
        invoke: (platform: unknown) =>
          adminModerationActions.unhide({
            request: formRequest({ targetType: "discussion", targetId: DISC_A_ID, notes: "" }),
            locals: adminLocals,
            platform,
          } as never),
      },
      {
        pending: false,
        invoke: (platform: unknown) =>
          adminModerationActions.redact({
            request: formRequest({
              targetType: "discussion",
              targetId: DISC_A_ID,
              newBody: "[scrubbed]",
              expectedRevision,
              notes: "",
            }),
            locals: adminLocals,
            platform,
          } as never),
      },
      {
        pending: true,
        invoke: (platform: unknown) =>
          adminModerationActions.deny({
            request: formRequest({ requestId: REQUEST_ID, notes: "" }),
            locals: adminLocals,
            platform,
          } as never),
      },
    ];

    for (const c of routeCases) {
      const purge = setupPurgeCapture();
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      const { db: txDb, tx } = withTrackedTransactions(handle.db);
      setupAdminDiscussionMock({ includePendingRequest: c.pending, txTracker: tx });

      const res = await runWithDb(txDb, () => c.invoke(purge.platform));
      await purge.flush();
      await handle.close();

      expect(res).toEqual({ ok: true });
      expect(purge.purgedUrls).toContain(
        "https://docolin.com/docolin/docolin/intro/discussions/7-broken-link",
      );
      expect(purge.purgedUrls).toContain("https://docolin.com/docolin/docolin/intro/discussions");
      expect(purge.purgedUrls).toContain(
        `https://docolin.com/api/discussions/edits/discussion/${DISC_A_ID}`,
      );
      expect(purge.purgedUrls).toContain(
        `https://docolin.com/api/discussions/edits/reply/${REPLY_A1_ID}`,
      );
      expect(purge.purgedUrls).toContain(
        `https://docolin.com/api/discussions/edits/reply/${REPLY_A2_ID}`,
      );
    }

    // Non-UUID targetId/requestId on admin routes returns 404 with zero DB queries.
    const queries: RecordedQuery[] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      queries.push(parseNeonBody(init));
      return Promise.resolve(neonJson([], []));
    };
    const badHandle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(badHandle.db, async () => {
      const badHide = await adminModerationActions.hide({
        request: formRequest({ targetType: "discussion", targetId: "not-a-uuid", notes: "" }),
        locals: adminLocals,
      } as never);
      expect(isActionFailure(badHide) && badHide.status === 404).toBe(true);

      const badDeny = await adminModerationActions.deny({
        request: formRequest({ requestId: "not-a-uuid", notes: "" }),
        locals: adminLocals,
      } as never);
      expect(isActionFailure(badDeny) && badDeny.status === 404).toBe(true);
    });
    await badHandle.close();
    expect(queries).toHaveLength(0);
  });

  it("rejects stale adminRedact submissions (409) on concurrent edits or redaction round trips while ignoring unrelated thread activity", async () => {
    const baseToken = await computeRevisionToken({
      bodyText: "leaked secret body",
      redactedAt: null,
      editCount: 0,
    });
    const adminLocals = { dbUser: { id: OWNER_ADMIN_ID, isPlatformAdmin: true } };

    // 1. Both queue reads and locked rereads emit fully table-qualified correlated
    //    editCount predicates (preventing Drizzle from stripping the outer qualifier
    //    in single-table selects). Verify both:
    //    (a) a stale form (opened at editCount=0) fails with 409 after a round-trip
    //        edit bumps editCount to 2 with the same bodyText, and
    //    (b) a fresh form on already-edited content (editCount=2) succeeds.
    for (const target of [
      {
        type: "discussion" as const,
        id: DISC_A_ID,
        table: '"discussions"',
        expectedEditCountPred:
          'from "discussion_edits" where "discussion_edits"."discussion_id" = "discussions"."id"',
      },
      {
        type: "discussion_reply" as const,
        id: REPLY_A1_ID,
        table: '"discussion_replies"',
        expectedEditCountPred:
          'from "discussion_reply_edits" where "discussion_reply_edits"."discussion_reply_id" = "discussion_replies"."id"',
      },
    ]) {
      for (const mode of ["stale", "fresh_with_history"] as const) {
        const expectedToken =
          mode === "stale"
            ? baseToken
            : await computeRevisionToken({
                bodyText: "leaked secret body",
                redactedAt: null,
                editCount: 2,
              });
        const queries: RecordedQuery[] = [];
        const lockOrder: string[] = [];
        const purge = setupPurgeCapture();
        const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
        const { db: txDb } = withTrackedTransactions(handle.db);
        neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
          const q = parseNeonBody(init);
          queries.push(q);
          if (q.query.includes("for no key update")) {
            if (q.query.includes('from "discussions"')) lockOrder.push("discussions");
            else if (q.query.includes('from "discussion_replies"'))
              lockOrder.push("discussion_replies");
          }
          if (q.query.includes(`from ${target.table}`) && q.query.includes('inner join "users"')) {
            return Promise.resolve(
              neonJson(
                [
                  [
                    DOCO_A_ID,
                    7,
                    "Broken link",
                    "leaked secret body",
                    null,
                    mode === "stale" ? 0 : 2,
                    false,
                    null,
                    USER_A_ID,
                    "alice",
                    "Alice",
                    null,
                  ],
                ],
                [
                  { name: "doco_id", dataTypeID: PG_TEXT },
                  { name: "number", dataTypeID: PG_INT4 },
                  { name: "title", dataTypeID: PG_TEXT },
                  { name: "body_text", dataTypeID: PG_TEXT },
                  { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
                  { name: "edit_count", dataTypeID: PG_INT4 },
                  { name: "is_redacted", dataTypeID: PG_BOOL },
                  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
                  { name: "created_by_user_id", dataTypeID: PG_TEXT },
                  { name: "handle", dataTypeID: PG_TEXT },
                  { name: "display_name", dataTypeID: PG_TEXT },
                  { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
                ],
              ),
            );
          }
          if (q.query.includes('from "docos"')) {
            return Promise.resolve(
              neonJson(
                [["docolin", "docolin", "docs/intro.md", "docs"]],
                [
                  { name: "slug", dataTypeID: PG_TEXT },
                  { name: "slug", dataTypeID: PG_TEXT },
                  { name: "path_in_source", dataTypeID: PG_TEXT },
                  { name: "subpath", dataTypeID: PG_TEXT },
                ],
              ),
            );
          }
          if (q.query.includes('from "reports"')) {
            return Promise.resolve(neonJson([], [{ name: "reason", dataTypeID: PG_TEXT }]));
          }
          if (q.query.includes('select "discussion_id" from "discussion_replies"')) {
            return Promise.resolve(
              neonJson([[DISC_A_ID]], [{ name: "discussion_id", dataTypeID: PG_TEXT }]),
            );
          }
          if (
            q.query.includes(
              '"hidden_by_user_id", "hidden_reason", "hidden_until" from "discussions"',
            )
          ) {
            return Promise.resolve(
              neonJson(
                [[DISC_A_ID, DOCO_A_ID, 7, "Broken link", USER_A_ID, null, null, null, null]],
                LOCKED_DISC_FIELDS,
              ),
            );
          }
          if (
            q.query.includes(
              'select "id", "doco_id", "number", "title", "hidden_at", "hidden_until" from "discussions"',
            )
          ) {
            return Promise.resolve(
              neonJson(
                [[DISC_A_ID, DOCO_A_ID, 7, "Broken link", null, null]],
                [
                  { name: "id", dataTypeID: PG_TEXT },
                  { name: "doco_id", dataTypeID: PG_TEXT },
                  { name: "number", dataTypeID: PG_INT4 },
                  { name: "title", dataTypeID: PG_TEXT },
                  { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
                  { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
                ],
              ),
            );
          }
          if (
            q.query.includes(
              '"hidden_by_user_id", "hidden_reason", "hidden_until" from "discussion_replies"',
            )
          ) {
            return Promise.resolve(
              neonJson(
                [[REPLY_A1_ID, DISC_A_ID, USER_A_ID, null, null, null, null]],
                LOCKED_REPLY_FIELDS,
              ),
            );
          }
          // Locked read returns editCount=2 ONLY when the generated SQL preserves the
          // fully qualified correlated predicate against the outer live table.
          if (
            q.query.includes('select "body_text", "redacted_at"') &&
            q.query.includes(`from ${target.table}`)
          ) {
            const count = q.query.includes(target.expectedEditCountPred) ? 2 : 0;
            return Promise.resolve(
              neonJson(
                [["leaked secret body", null, count]],
                [
                  { name: "body_text", dataTypeID: PG_TEXT },
                  { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
                  { name: "edit_count", dataTypeID: PG_INT4 },
                ],
              ),
            );
          }
          if (q.query.includes('from "discussion_replies"')) {
            return Promise.resolve(neonJson([], [{ name: "id", dataTypeID: PG_TEXT }]));
          }
          return Promise.resolve(neonJson([], [], "UPDATE"));
        };

        const res = await runWithDb(txDb, () =>
          adminModerationActions.redact({
            request: formRequest({
              targetType: target.type,
              targetId: target.id,
              newBody: "[scrubbed]",
              expectedRevision: expectedToken,
              notes: "",
            }),
            locals: adminLocals,
            platform: purge.platform,
          } as never),
        );
        await purge.flush();
        await handle.close();

        const viewQuery = queries.find(
          (q) => q.query.includes(`from ${target.table}`) && q.query.includes('inner join "users"'),
        );
        const lockedRevQuery = queries.find(
          (q) =>
            q.query.includes('select "body_text", "redacted_at"') &&
            q.query.includes(`from ${target.table}`),
        );
        expect(viewQuery?.query).toContain(target.expectedEditCountPred);
        expect(lockedRevQuery?.query).toContain(target.expectedEditCountPred);
        expect(lockOrder).toEqual(
          target.type === "discussion" ? ["discussions"] : ["discussions", "discussion_replies"],
        );

        if (mode === "stale") {
          expect(isActionFailure(res) && res.status === 409).toBe(true);
          expect(queries.some((q) => q.query.toLowerCase().startsWith("update"))).toBe(false);
          expect(queries.some((q) => q.query.toLowerCase().startsWith("insert"))).toBe(false);
          expect(purge.purgedUrls).toHaveLength(0);
        } else {
          expect(res).toEqual({ ok: true });
          expect(queries.some((q) => q.query.includes(`update ${target.table}`))).toBe(true);
          expect(purge.purgedUrls.length).toBeGreaterThan(0);
        }
      }
    }

    // 2. A staff redaction round trip that restores the original body still invalidates
    //    earlier tokens because redactedAt advances monotonically, while unrelated thread
    //    activity (new replies / status changes bumping updatedAt) leaves the token valid.
    const afterRedactionRoundTrip = await computeRevisionToken({
      bodyText: "leaked secret body",
      redactedAt: new Date("2026-05-01T00:00:00.001Z"),
      editCount: 0,
    });
    expect(afterRedactionRoundTrip).not.toBe(baseToken);

    const sameContentDifferentUpdatedAt = await computeRevisionToken({
      bodyText: "leaked secret body",
      redactedAt: null,
      editCount: 0,
    });
    expect(sameContentDifferentUpdatedAt).toBe(baseToken);
  });

  it("locks parent discussion before reply in adminHide and adminRedact and purges post-lock renamed HTML and raw URLs", async () => {
    const replyToken = await computeRevisionToken({
      bodyText: "secret reply",
      redactedAt: null,
      editCount: 0,
    });

    for (const op of ["hide", "redact"] as const) {
      const lockOrder: string[] = [];
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      const { db: txDb } = withTrackedTransactions(handle.db);
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        const q = parseNeonBody(init);
        if (q.query.includes("for no key update")) {
          if (q.query.includes('from "discussions"')) lockOrder.push("discussions");
          else if (q.query.includes('from "discussion_replies"'))
            lockOrder.push("discussion_replies");
        }
        // Preflight view sees old title "Broken link".
        if (
          q.query.includes('from "discussion_replies"') &&
          q.query.includes('inner join "users"')
        ) {
          return Promise.resolve(
            neonJson(
              [
                [
                  DOCO_A_ID,
                  7,
                  "Broken link",
                  "secret reply",
                  null,
                  0,
                  false,
                  null,
                  USER_A_ID,
                  "alice",
                  "Alice",
                  null,
                ],
              ],
              [
                { name: "doco_id", dataTypeID: PG_TEXT },
                { name: "number", dataTypeID: PG_INT4 },
                { name: "title", dataTypeID: PG_TEXT },
                { name: "body_text", dataTypeID: PG_TEXT },
                { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "edit_count", dataTypeID: PG_INT4 },
                { name: "is_redacted", dataTypeID: PG_BOOL },
                { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "created_by_user_id", dataTypeID: PG_TEXT },
                { name: "handle", dataTypeID: PG_TEXT },
                { name: "display_name", dataTypeID: PG_TEXT },
                { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
              ],
            ),
          );
        }
        if (q.query.includes('select "discussion_id" from "discussion_replies"')) {
          return Promise.resolve(
            neonJson([[DISC_A_ID]], [{ name: "discussion_id", dataTypeID: PG_TEXT }]),
          );
        }
        // Locked parent read observes the concurrent rename to "Renamed Thread".
        if (
          q.query.includes(
            'select "id", "doco_id", "number", "title", "hidden_at", "hidden_until" from "discussions"',
          ) &&
          q.query.includes("for no key update")
        ) {
          return Promise.resolve(
            neonJson(
              [[DISC_A_ID, DOCO_A_ID, 7, "Renamed Thread", null, null]],
              [
                { name: "id", dataTypeID: PG_TEXT },
                { name: "doco_id", dataTypeID: PG_TEXT },
                { name: "number", dataTypeID: PG_INT4 },
                { name: "title", dataTypeID: PG_TEXT },
                { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
              ],
            ),
          );
        }
        if (
          q.query.includes(
            '"hidden_by_user_id", "hidden_reason", "hidden_until" from "discussion_replies"',
          ) &&
          q.query.includes("for no key update")
        ) {
          return Promise.resolve(
            neonJson(
              [[REPLY_A1_ID, DISC_A_ID, USER_A_ID, null, null, null, null]],
              LOCKED_REPLY_FIELDS,
            ),
          );
        }
        if (
          q.query.includes('select "body_text", "redacted_at"') &&
          q.query.includes('from "discussion_replies"')
        ) {
          return Promise.resolve(
            neonJson(
              [["secret reply", null, 0]],
              [
                { name: "body_text", dataTypeID: PG_TEXT },
                { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "edit_count", dataTypeID: PG_INT4 },
              ],
            ),
          );
        }
        if (q.query.includes('from "docos"')) {
          return Promise.resolve(
            neonJson(
              [["docolin", "docolin", "docs/intro.md", "docs"]],
              [
                { name: "slug", dataTypeID: PG_TEXT },
                { name: "slug", dataTypeID: PG_TEXT },
                { name: "path_in_source", dataTypeID: PG_TEXT },
                { name: "subpath", dataTypeID: PG_TEXT },
              ],
            ),
          );
        }
        if (q.query.includes('from "reports"')) {
          return Promise.resolve(neonJson([], [{ name: "reason", dataTypeID: PG_TEXT }]));
        }
        return Promise.resolve(neonJson([], [], "UPDATE"));
      };

      const res = await runWithDb(txDb, () =>
        op === "hide"
          ? adminHide({
              targetType: "discussion_reply",
              targetId: REPLY_A1_ID,
              actorUserId: OWNER_ADMIN_ID,
              notes: "",
            })
          : adminRedact({
              targetType: "discussion_reply",
              targetId: REPLY_A1_ID,
              actorUserId: OWNER_ADMIN_ID,
              newBody: "[scrubbed]",
              expectedRevision: replyToken,
              notes: "",
            }),
      );
      await handle.close();

      expect(res.ok).toBe(true);
      expect(lockOrder).toEqual(["discussions", "discussion_replies"]);
      if (res.ok) {
        expect(res.purgeUrls).toContain(
          "https://docolin.com/docolin/docolin/intro/discussions/7-renamed-thread",
        );
        expect(res.purgeUrls).toContain(
          "https://docolin.com/raw/docolin/docolin/intro/discussions/7-renamed-thread",
        );
        expect(res.purgeUrls).toContain(
          `https://docolin.com/api/discussions/edits/reply/${REPLY_A1_ID}`,
        );
      }
    }
  });

  it("prevents denyDeletion from reversing a later staff adminHide and claims pending status atomically", async () => {
    // Stateful simulation: user files deletion on reply -> staff runs adminHide
    // (superseding pending request) -> stale denyDeletion fails; plus strict claim SQL check.
    const state = {
      replyHiddenAt: null as string | null,
      replyHiddenBy: null as string | null,
      replyHiddenReason: null as string | null,
      requestStatus: null as "pending" | "approved" | "denied" | null,
      requestCreatedAt: null as string | null,
      unhideCalls: 0,
      auditInserts: 0,
    };
    const lockOrder: string[] = [];
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const { db: txDb } = withTrackedTransactions(handle.db);
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      if (q.query.includes("for no key update")) {
        if (q.query.includes('from "discussions"')) lockOrder.push("discussions");
        else if (q.query.includes('from "discussion_replies"'))
          lockOrder.push("discussion_replies");
      }
      // 1. Unlocked resolveTarget("discussion_reply")
      if (
        q.query.includes('from "discussion_replies" inner join "discussions"') &&
        !q.query.includes('inner join "users"')
      ) {
        return Promise.resolve(
          neonJson(
            [
              [
                REPLY_A1_ID,
                DOCO_A_ID,
                DISC_A_ID,
                7,
                "Broken link",
                USER_A_ID,
                state.replyHiddenAt,
                null,
                null,
                null,
              ],
            ],
            RESOLVE_REPLY_FIELDS,
          ),
        );
      }
      // 2. Parent lookup inside locked resolveTarget("discussion_reply")
      if (q.query.includes('select "discussion_id" from "discussion_replies"')) {
        return Promise.resolve(
          neonJson([[DISC_A_ID]], [{ name: "discussion_id", dataTypeID: PG_TEXT }]),
        );
      }
      // 3. Locked parent discussion inside resolveTarget
      if (
        q.query.includes(
          'select "id", "doco_id", "number", "title", "hidden_at", "hidden_until" from "discussions"',
        ) &&
        q.query.includes("for no key update")
      ) {
        return Promise.resolve(
          neonJson(
            [[DISC_A_ID, DOCO_A_ID, 7, "Broken link", null, null]],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "doco_id", dataTypeID: PG_TEXT },
              { name: "number", dataTypeID: PG_INT4 },
              { name: "title", dataTypeID: PG_TEXT },
              { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
            ],
          ),
        );
      }
      // 4. Locked reply inside resolveTarget
      if (
        q.query.includes(
          '"hidden_by_user_id", "hidden_reason", "hidden_until" from "discussion_replies"',
        ) &&
        q.query.includes("for no key update")
      ) {
        return Promise.resolve(
          neonJson(
            [
              [
                REPLY_A1_ID,
                DISC_A_ID,
                USER_A_ID,
                state.replyHiddenAt,
                state.replyHiddenBy,
                state.replyHiddenReason,
                null,
              ],
            ],
            LOCKED_REPLY_FIELDS,
          ),
        );
      }
      // 5. resolveTargetView("discussion_reply")
      if (q.query.includes('from "discussion_replies"') && q.query.includes('inner join "users"')) {
        return Promise.resolve(
          neonJson(
            [
              [
                DOCO_A_ID,
                7,
                "Broken link",
                "reply body",
                null,
                0,
                false,
                state.replyHiddenAt,
                USER_A_ID,
                "alice",
                "Alice",
                null,
              ],
            ],
            [
              { name: "doco_id", dataTypeID: PG_TEXT },
              { name: "number", dataTypeID: PG_INT4 },
              { name: "title", dataTypeID: PG_TEXT },
              { name: "body_text", dataTypeID: PG_TEXT },
              { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "edit_count", dataTypeID: PG_INT4 },
              { name: "is_redacted", dataTypeID: PG_BOOL },
              { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "created_by_user_id", dataTypeID: PG_TEXT },
              { name: "handle", dataTypeID: PG_TEXT },
              { name: "display_name", dataTypeID: PG_TEXT },
              { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
            ],
          ),
        );
      }
      if (q.query.includes('from "docos"') && q.query.includes("admin_user_id")) {
        return Promise.resolve(
          neonJson([[OWNER_ADMIN_ID]], [{ name: "admin_user_id", dataTypeID: PG_TEXT }]),
        );
      }
      if (q.query.includes('from "docos"')) {
        return Promise.resolve(
          neonJson(
            [["docolin", "docolin", "docs/intro.md", "docs"]],
            [
              { name: "slug", dataTypeID: PG_TEXT },
              { name: "slug", dataTypeID: PG_TEXT },
              { name: "path_in_source", dataTypeID: PG_TEXT },
              { name: "subpath", dataTypeID: PG_TEXT },
            ],
          ),
        );
      }
      if (q.query.includes('from "reports"')) {
        return Promise.resolve(neonJson([], [{ name: "reason", dataTypeID: PG_TEXT }]));
      }
      if (q.query.includes('insert into "deletion_requests"')) {
        state.requestStatus = "pending";
        state.requestCreatedAt =
          typeof q.params[5] === "string" ? q.params[5] : DISC_UPDATED_AT.toISOString();
        return Promise.resolve(
          neonJson([[REQUEST_ID]], [{ name: "id", dataTypeID: PG_TEXT }], "INSERT"),
        );
      }
      if (q.query.includes('from "deletion_requests"')) {
        return Promise.resolve(
          neonJson(
            [
              [
                "discussion_reply",
                REPLY_A1_ID,
                "author_request",
                USER_A_ID,
                state.requestStatus,
                state.requestCreatedAt ?? DISC_UPDATED_AT.toISOString(),
              ],
            ],
            [
              { name: "target_type", dataTypeID: PG_TEXT },
              { name: "target_id", dataTypeID: PG_TEXT },
              { name: "reason", dataTypeID: PG_TEXT },
              { name: "requested_by_user_id", dataTypeID: PG_TEXT },
              { name: "status", dataTypeID: PG_TEXT },
              { name: "created_at", dataTypeID: PG_TIMESTAMPTZ },
            ],
          ),
        );
      }
      if (q.query.includes('update "deletion_requests"')) {
        if (q.query.includes("returning")) {
          const validPredicate = isStrictClaimQuery(q, REQUEST_ID);
          const canClaim = validPredicate && state.requestStatus === "pending";
          if (canClaim) {
            state.requestStatus = q.params[0] === "denied" ? "denied" : "approved";
          }
          return Promise.resolve(
            neonJson(
              canClaim ? [[REQUEST_ID]] : [],
              [{ name: "id", dataTypeID: PG_TEXT }],
              "UPDATE",
            ),
          );
        }
        // Supersede update by (target_type, target_id, status = 'pending')
        if (
          q.query.includes('"deletion_requests"."status" = ') &&
          q.params.includes("pending") &&
          state.requestStatus === "pending"
        ) {
          state.requestStatus = q.params[0] === "denied" ? "denied" : "approved";
        }
        return Promise.resolve(neonJson([], [], "UPDATE"));
      }
      if (q.query.includes('update "discussion_replies"')) {
        if (q.query.includes('"hidden_at" = $1') && q.params[0] === null) {
          state.unhideCalls += 1;
          state.replyHiddenAt = null;
          state.replyHiddenBy = null;
          state.replyHiddenReason = null;
        } else {
          state.replyHiddenAt =
            typeof q.params[0] === "string" ? q.params[0] : new Date().toISOString();
          state.replyHiddenBy = typeof q.params[1] === "string" ? q.params[1] : "staff";
          state.replyHiddenReason = typeof q.params[2] === "string" ? q.params[2] : "other";
        }
        return Promise.resolve(neonJson([], [], "UPDATE"));
      }
      if (q.query.includes('insert into "moderation_actions"')) {
        state.auditInserts += 1;
        return Promise.resolve(neonJson([], [], "INSERT"));
      }
      return Promise.resolve(neonJson([], [], "INSERT"));
    };

    await runWithDb(txDb, async () => {
      // Step 1: Author files deletion request (hides reply, creates pending request).
      const filed = await fileDeletionRequest({
        targetType: "discussion_reply",
        targetId: REPLY_A1_ID,
        scope: { kind: "discussion", discussionId: DISC_A_ID },
        reason: "author_request",
        details: "",
        user: { id: USER_A_ID, isPlatformAdmin: false },
      });
      expect(filed.ok).toBe(true);
      expect(state.requestStatus).toBe("pending");
      expect(lockOrder).toEqual(["discussions", "discussion_replies"]);

      // Step 2: Platform staff applies an independent hide (locking D -> R first), superseding the pending request.
      const hidden = await adminHide({
        targetType: "discussion_reply",
        targetId: REPLY_A1_ID,
        actorUserId: OWNER_ADMIN_ID,
        notes: "policy violation",
      });
      expect(hidden.ok).toBe(true);
      expect(state.requestStatus).toBe("approved");
      expect(state.replyHiddenBy).toBe(OWNER_ADMIN_ID);

      // Step 3: Denying the superseded request fails and never unhides the staff-hidden reply.
      const auditsBeforeDeny = state.auditInserts;
      const denied = await denyDeletion({
        requestId: REQUEST_ID,
        actorUserId: OWNER_ADMIN_ID,
        notes: "nope",
      });
      expect(denied).toEqual({ ok: false, reason: "not_found" });
      expect(state.unhideCalls).toBe(0);
      expect(state.replyHiddenBy).toBe(OWNER_ADMIN_ID);
      expect(state.auditInserts).toBe(auditsBeforeDeny);
    });
    await handle.close();

    // Concurrent-race window where preflight loadPendingRequest saw "pending" and the target's hide
    // still matches, then another reviewer resolved it before resolveRequest ran inside the transaction.
    // The mock asserts the exact WHERE ("deletion_requests"."id" = $N and "deletion_requests"."status" = $M)
    // RETURNING "id" predicate and bound [REQUEST_ID, "pending"] params.
    let validClaimCalls = 0;
    let invalidClaimCalls = 0;
    let unhideInRace = 0;
    let raceAuditInserts = 0;
    const raceHandle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const { db: raceDb } = withTrackedTransactions(raceHandle.db);
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      if (q.query.includes('from "deletion_requests"')) {
        return Promise.resolve(
          neonJson(
            [
              [
                "discussion",
                DISC_A_ID,
                "spam",
                USER_B_ID,
                "pending",
                DISC_UPDATED_AT.toISOString(),
              ],
            ],
            [
              { name: "target_type", dataTypeID: PG_TEXT },
              { name: "target_id", dataTypeID: PG_TEXT },
              { name: "reason", dataTypeID: PG_TEXT },
              { name: "requested_by_user_id", dataTypeID: PG_TEXT },
              { name: "status", dataTypeID: PG_TEXT },
              { name: "created_at", dataTypeID: PG_TIMESTAMPTZ },
            ],
          ),
        );
      }
      if (q.query.includes('from "discussions"') && q.query.includes('inner join "users"')) {
        return Promise.resolve(
          neonJson(
            [
              [
                DOCO_A_ID,
                7,
                "Broken link",
                "body",
                null,
                0,
                false,
                DISC_UPDATED_AT.toISOString(),
                USER_A_ID,
                "alice",
                "Alice",
                null,
              ],
            ],
            [
              { name: "doco_id", dataTypeID: PG_TEXT },
              { name: "number", dataTypeID: PG_INT4 },
              { name: "title", dataTypeID: PG_TEXT },
              { name: "body_text", dataTypeID: PG_TEXT },
              { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "edit_count", dataTypeID: PG_INT4 },
              { name: "is_redacted", dataTypeID: PG_BOOL },
              { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "created_by_user_id", dataTypeID: PG_TEXT },
              { name: "handle", dataTypeID: PG_TEXT },
              { name: "display_name", dataTypeID: PG_TEXT },
              { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
            ],
          ),
        );
      }
      if (q.query.includes('from "docos"')) {
        return Promise.resolve(
          neonJson(
            [["docolin", "docolin", "docs/intro.md", "docs"]],
            [
              { name: "slug", dataTypeID: PG_TEXT },
              { name: "slug", dataTypeID: PG_TEXT },
              { name: "path_in_source", dataTypeID: PG_TEXT },
              { name: "subpath", dataTypeID: PG_TEXT },
            ],
          ),
        );
      }
      if (
        q.query.includes(
          '"hidden_by_user_id", "hidden_reason", "hidden_until" from "discussions"',
        ) &&
        q.query.includes("for no key update")
      ) {
        return Promise.resolve(
          neonJson(
            [
              [
                DISC_A_ID,
                DOCO_A_ID,
                7,
                "Broken link",
                USER_A_ID,
                DISC_UPDATED_AT.toISOString(),
                USER_B_ID,
                "spam",
                null,
              ],
            ],
            LOCKED_DISC_FIELDS,
          ),
        );
      }
      if (q.query.includes('update "deletion_requests"')) {
        if (isStrictClaimQuery(q, REQUEST_ID)) {
          validClaimCalls += 1;
          // 0 rows claimed -> another reviewer already resolved it.
          return Promise.resolve(neonJson([], [{ name: "id", dataTypeID: PG_TEXT }], "UPDATE"));
        }
        invalidClaimCalls += 1;
        // Return a row if the predicate were missing so an unguarded UPDATE would fail the test.
        return Promise.resolve(
          neonJson([[REQUEST_ID]], [{ name: "id", dataTypeID: PG_TEXT }], "UPDATE"),
        );
      }
      if (q.query.includes('update "discussions"')) {
        unhideInRace += 1;
      }
      if (q.query.includes('insert into "moderation_actions"')) {
        raceAuditInserts += 1;
      }
      return Promise.resolve(neonJson([], [], "UPDATE"));
    };

    await runWithDb(raceDb, async () => {
      expect(
        await denyDeletion({ requestId: REQUEST_ID, actorUserId: OWNER_ADMIN_ID, notes: "" }),
      ).toEqual({ ok: false, reason: "not_found" });
      expect(
        await approveDeletion({ requestId: REQUEST_ID, actorUserId: OWNER_ADMIN_ID, notes: "" }),
      ).toEqual({ ok: false, reason: "not_found" });
    });
    await raceHandle.close();

    expect(validClaimCalls).toBe(2);
    expect(invalidClaimCalls).toBe(0);
    expect(unhideInRace).toBe(0);
    expect(raceAuditInserts).toBe(0);
  });

  it("supersedes pending deletion requests on adminUnhide/adminRedact and fails closed on legacy outlived requests during approve/deny", async () => {
    const REQ_A = "00000000-0000-4000-8000-0000000000d1";
    const REQ_B = "00000000-0000-4000-8000-0000000000d2";
    const tsA = "2026-05-01T00:00:00.000Z";
    const tsB = "2026-05-01T00:05:00.000Z";

    // 1. adminUnhide and adminRedact both supersede pending deletion_requests to "denied" under lock.
    for (const action of ["unhide", "redact"] as const) {
      const supersededStatuses: string[] = [];
      const token = await computeRevisionToken({
        bodyText: "body",
        redactedAt: null,
        editCount: 0,
      });
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      const { db: txDb } = withTrackedTransactions(handle.db);
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        const q = parseNeonBody(init);
        if (q.query.includes('from "discussions"') && q.query.includes('inner join "users"')) {
          return Promise.resolve(
            neonJson(
              [
                [
                  DOCO_A_ID,
                  7,
                  "Broken link",
                  "body",
                  null,
                  0,
                  false,
                  tsA,
                  USER_A_ID,
                  "alice",
                  "Alice",
                  null,
                ],
              ],
              [
                { name: "doco_id", dataTypeID: PG_TEXT },
                { name: "number", dataTypeID: PG_INT4 },
                { name: "title", dataTypeID: PG_TEXT },
                { name: "body_text", dataTypeID: PG_TEXT },
                { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "edit_count", dataTypeID: PG_INT4 },
                { name: "is_redacted", dataTypeID: PG_BOOL },
                { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "created_by_user_id", dataTypeID: PG_TEXT },
                { name: "handle", dataTypeID: PG_TEXT },
                { name: "display_name", dataTypeID: PG_TEXT },
                { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
              ],
            ),
          );
        }
        if (
          q.query.includes(
            '"hidden_by_user_id", "hidden_reason", "hidden_until" from "discussions"',
          )
        ) {
          return Promise.resolve(
            neonJson(
              [[DISC_A_ID, DOCO_A_ID, 7, "Broken link", USER_A_ID, tsA, USER_B_ID, "spam", null]],
              LOCKED_DISC_FIELDS,
            ),
          );
        }
        if (q.query.includes('select "body_text", "redacted_at"')) {
          return Promise.resolve(
            neonJson(
              [["body", null, 0]],
              [
                { name: "body_text", dataTypeID: PG_TEXT },
                { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "edit_count", dataTypeID: PG_INT4 },
              ],
            ),
          );
        }
        if (q.query.includes('update "deletion_requests"')) {
          supersededStatuses.push(String(q.params[0]));
          return Promise.resolve(neonJson([], [], "UPDATE"));
        }
        if (q.query.includes('from "docos"')) {
          return Promise.resolve(
            neonJson(
              [["docolin", "docolin", "docs/intro.md", "docs"]],
              [
                { name: "slug", dataTypeID: PG_TEXT },
                { name: "slug", dataTypeID: PG_TEXT },
                { name: "path_in_source", dataTypeID: PG_TEXT },
                { name: "subpath", dataTypeID: PG_TEXT },
              ],
            ),
          );
        }
        if (q.query.includes('from "reports"')) {
          return Promise.resolve(neonJson([], [{ name: "reason", dataTypeID: PG_TEXT }]));
        }
        if (q.query.includes('from "discussion_replies"')) {
          return Promise.resolve(neonJson([], [{ name: "id", dataTypeID: PG_TEXT }]));
        }
        return Promise.resolve(neonJson([], [], "UPDATE"));
      };

      const res = await runWithDb(txDb, () =>
        action === "unhide"
          ? adminUnhide({
              targetType: "discussion",
              targetId: DISC_A_ID,
              actorUserId: OWNER_ADMIN_ID,
              notes: "",
            })
          : adminRedact({
              targetType: "discussion",
              targetId: DISC_A_ID,
              actorUserId: OWNER_ADMIN_ID,
              newBody: "[scrubbed]",
              expectedRevision: token,
              notes: "",
            }),
      );
      await handle.close();
      expect(res.ok).toBe(true);
      expect(supersededStatuses).toEqual(["denied"]);
    }

    const tsLegacySkew = "2026-05-01T00:00:00.250Z";
    const tsEarlierOverlap = "2026-04-30T23:59:59.850Z";
    const tsLongBefore = "2026-04-30T23:50:00.000Z";
    const expectedOverlapFloor = "2026-04-30T23:55:00.000Z";

    const EXPECTED_COMPETING_REQ_SQL =
      'select "id" from "deletion_requests" where ("deletion_requests"."target_type" = $1 and "deletion_requests"."target_id" = $2 and "deletion_requests"."id" <> $3 and ("deletion_requests"."status" = $4 or "deletion_requests"."created_at" >= $5)) limit $6';
    const EXPECTED_COMPETING_ACTION_SQL =
      'select "id" from "moderation_actions" where ("moderation_actions"."target_type" = $1 and "moderation_actions"."target_id" = $2 and (("moderation_actions"."action_type" = $3 and "moderation_actions"."created_at" >= $4) or ("moderation_actions"."action_type" in ($5, $6, $7, $8, $9) and "moderation_actions"."created_at" >= $10))) limit $11';

    interface SimReqRow {
      id: string;
      status: string;
      createdAt: string;
    }
    interface SimActionRow {
      id: string;
      actionType: string;
      createdAt: string;
    }

    // Evaluates the exact generated SQL predicates and bound params against simulated
    // DB rows so any regression in id <> $3, status = 'pending', or overlapFloor bounds
    // fails the test directly.
    function evalCompetingReqProbe(q: RecordedQuery, rows: SimReqRow[]): string[][] {
      expect(q.query).toBe(EXPECTED_COMPETING_REQ_SQL);
      expect(q.params).toEqual([
        "discussion",
        DISC_A_ID,
        REQ_A,
        "pending",
        expectedOverlapFloor,
        "1",
      ]);
      const excludedId = String(q.params[2]);
      const statusMatch = String(q.params[3]);
      const floorMs = Date.parse(String(q.params[4]));
      const hit = rows.find(
        (r) =>
          r.id !== excludedId && (r.status === statusMatch || Date.parse(r.createdAt) >= floorMs),
      );
      return hit ? [[hit.id]] : [];
    }

    function evalCompetingActionProbe(q: RecordedQuery, rows: SimActionRow[]): string[][] {
      expect(q.query).toBe(EXPECTED_COMPETING_ACTION_SQL);
      expect(q.params).toEqual([
        "discussion",
        DISC_A_ID,
        "hidden",
        expectedOverlapFloor,
        "unhidden",
        "redacted",
        "approved_deletion",
        "denied_deletion",
        "hard_deleted",
        tsA,
        "1",
      ]);
      const hideType = String(q.params[2]);
      const hideFloorMs = Date.parse(String(q.params[3]));
      const stateTypes = new Set(q.params.slice(4, 9).map(String));
      const stateFloorMs = Date.parse(String(q.params[9]));
      const hit = rows.find(
        (r) =>
          (r.actionType === hideType && Date.parse(r.createdAt) >= hideFloorMs) ||
          (stateTypes.has(r.actionType) && Date.parse(r.createdAt) >= stateFloorMs),
      );
      return hit ? [[hit.id]] : [];
    }

    // 2. Legacy outlived or ambiguous Request A (still "pending" in DB):
    //    (a) Target was re-hidden by Request B (5 minutes later, outside skew window)
    //    (b) Target hide was cleared (hidden_at = null, content is public)
    //    (c) Earlier-starting overlapping legacy request (tx started 150ms before REQ_A,
    //        wrote hide 250ms after REQ_A) -> evaluated against overlapFloor + status='pending'
    //    (d) Earlier-starting overlapping staff hide (tx started 150ms before REQ_A,
    //        wrote hide 250ms after REQ_A with same actor/reason) -> evaluated against overlapFloor
    //    (e) Later state-changing moderation action (unhidden) after REQ_A
    for (const scenario of [
      {
        label: "deny A after newer request B installed its own hide outside skew window",
        hiddenAt: tsB,
        hiddenBy: USER_B_ID,
        hiddenReason: "spam",
        reqRows: [{ id: REQ_A, status: "pending", createdAt: tsA }],
        actionRows: [],
        expectedSupersedeStatus: "approved",
        run: () => denyDeletion({ requestId: REQ_A, actorUserId: OWNER_ADMIN_ID, notes: "" }),
      },
      {
        label: "approve A after target was already unhidden/redacted",
        hiddenAt: null,
        hiddenBy: null,
        hiddenReason: null,
        reqRows: [{ id: REQ_A, status: "pending", createdAt: tsA }],
        actionRows: [],
        expectedSupersedeStatus: "denied",
        run: () => approveDeletion({ requestId: REQ_A, actorUserId: OWNER_ADMIN_ID, notes: "" }),
      },
      {
        label: "deny A when an earlier-starting overlapping legacy request wrote the active hide",
        hiddenAt: tsLegacySkew,
        hiddenBy: USER_B_ID,
        hiddenReason: "spam",
        reqRows: [
          { id: REQ_A, status: "pending", createdAt: tsA },
          { id: REQ_B, status: "pending", createdAt: tsEarlierOverlap },
        ],
        actionRows: [],
        expectedSupersedeStatus: "approved",
        run: () => denyDeletion({ requestId: REQ_A, actorUserId: OWNER_ADMIN_ID, notes: "" }),
      },
      {
        label: "deny A when an earlier-starting overlapping staff hide wrote the active hide",
        hiddenAt: tsLegacySkew,
        hiddenBy: USER_B_ID,
        hiddenReason: "spam",
        reqRows: [{ id: REQ_A, status: "pending", createdAt: tsA }],
        actionRows: [
          {
            id: "00000000-0000-4000-8000-0000000000e1",
            actionType: "hidden",
            createdAt: tsEarlierOverlap,
          },
        ],
        expectedSupersedeStatus: "approved",
        run: () => denyDeletion({ requestId: REQ_A, actorUserId: OWNER_ADMIN_ID, notes: "" }),
      },
      {
        label: "deny A within 60s skew when a later state-changing moderation action exists",
        hiddenAt: tsLegacySkew,
        hiddenBy: USER_B_ID,
        hiddenReason: "spam",
        reqRows: [{ id: REQ_A, status: "pending", createdAt: tsA }],
        actionRows: [
          {
            id: "00000000-0000-4000-8000-0000000000e2",
            actionType: "unhidden",
            createdAt: tsLegacySkew,
          },
        ],
        expectedSupersedeStatus: "approved",
        run: () => denyDeletion({ requestId: REQ_A, actorUserId: OWNER_ADMIN_ID, notes: "" }),
      },
    ]) {
      let unhideCalls = 0;
      let inboxCalls = 0;
      let auditCalls = 0;
      const supersededStatuses: string[] = [];
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      const { db: txDb } = withTrackedTransactions(handle.db);
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        const q = parseNeonBody(init);
        if (
          q.query.includes('select "target_type"') &&
          q.query.includes('from "deletion_requests"')
        ) {
          expect(q.params).toEqual([REQ_A, "1"]);
          return Promise.resolve(
            neonJson(
              [["discussion", DISC_A_ID, "spam", USER_B_ID, "pending", tsA]],
              [
                { name: "target_type", dataTypeID: PG_TEXT },
                { name: "target_id", dataTypeID: PG_TEXT },
                { name: "reason", dataTypeID: PG_TEXT },
                { name: "requested_by_user_id", dataTypeID: PG_TEXT },
                { name: "status", dataTypeID: PG_TEXT },
                { name: "created_at", dataTypeID: PG_TIMESTAMPTZ },
              ],
            ),
          );
        }
        if (q.query.includes('select "id" from "deletion_requests"')) {
          return Promise.resolve(
            neonJson(evalCompetingReqProbe(q, scenario.reqRows), [
              { name: "id", dataTypeID: PG_TEXT },
            ]),
          );
        }
        if (q.query.includes('select "id" from "moderation_actions"')) {
          return Promise.resolve(
            neonJson(evalCompetingActionProbe(q, scenario.actionRows), [
              { name: "id", dataTypeID: PG_TEXT },
            ]),
          );
        }
        if (q.query.includes('from "discussions"') && q.query.includes('inner join "users"')) {
          return Promise.resolve(
            neonJson(
              [
                [
                  DOCO_A_ID,
                  7,
                  "Broken link",
                  "body",
                  null,
                  0,
                  false,
                  scenario.hiddenAt,
                  USER_A_ID,
                  "alice",
                  "Alice",
                  null,
                ],
              ],
              [
                { name: "doco_id", dataTypeID: PG_TEXT },
                { name: "number", dataTypeID: PG_INT4 },
                { name: "title", dataTypeID: PG_TEXT },
                { name: "body_text", dataTypeID: PG_TEXT },
                { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "edit_count", dataTypeID: PG_INT4 },
                { name: "is_redacted", dataTypeID: PG_BOOL },
                { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "created_by_user_id", dataTypeID: PG_TEXT },
                { name: "handle", dataTypeID: PG_TEXT },
                { name: "display_name", dataTypeID: PG_TEXT },
                { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
              ],
            ),
          );
        }
        if (q.query.includes('from "docos"')) {
          return Promise.resolve(
            neonJson(
              [["docolin", "docolin", "docs/intro.md", "docs"]],
              [
                { name: "slug", dataTypeID: PG_TEXT },
                { name: "slug", dataTypeID: PG_TEXT },
                { name: "path_in_source", dataTypeID: PG_TEXT },
                { name: "subpath", dataTypeID: PG_TEXT },
              ],
            ),
          );
        }
        if (
          q.query.includes(
            '"hidden_by_user_id", "hidden_reason", "hidden_until" from "discussions"',
          ) &&
          q.query.includes("for no key update")
        ) {
          return Promise.resolve(
            neonJson(
              [
                [
                  DISC_A_ID,
                  DOCO_A_ID,
                  7,
                  "Broken link",
                  USER_A_ID,
                  scenario.hiddenAt,
                  scenario.hiddenBy,
                  scenario.hiddenReason,
                  null,
                ],
              ],
              LOCKED_DISC_FIELDS,
            ),
          );
        }
        if (isStrictClaimQuery(q, REQ_A)) {
          supersededStatuses.push(String(q.params[0]));
          return Promise.resolve(
            neonJson([[REQ_A]], [{ name: "id", dataTypeID: PG_TEXT }], "UPDATE"),
          );
        }
        if (q.query.includes('update "discussions"')) unhideCalls += 1;
        if (q.query.includes('insert into "inbox_messages"')) inboxCalls += 1;
        if (q.query.includes('insert into "moderation_actions"')) auditCalls += 1;
        return Promise.resolve(neonJson([], [], "UPDATE"));
      };

      const res = await runWithDb(txDb, scenario.run);
      await handle.close();

      expect(res).toEqual({ ok: false, reason: "not_found" });
      expect(supersededStatuses).toEqual([scenario.expectedSupersedeStatus]);
      expect(unhideCalls).toBe(0);
      expect(inboxCalls).toBe(0);
      expect(auditCalls).toBe(0);
    }

    // 3. Valid pre-upgrade Request A with differing DB created_at (tsA) and Worker
    //    hidden_at (tsLegacySkew, 250ms apart), matching requester + reason, its own
    //    requested_deletion audit row, plus an unrelated older resolved request/unhide
    //    well before the 5-minute overlap lookback window: both denyDeletion and
    //    approveDeletion succeed normally with audit trail and inbox notice.
    const validLegacyReqRows: SimReqRow[] = [
      { id: REQ_A, status: "pending", createdAt: tsA },
      { id: REQ_B, status: "denied", createdAt: tsLongBefore },
    ];
    const validLegacyActionRows: SimActionRow[] = [
      {
        id: "00000000-0000-4000-8000-0000000000e3",
        actionType: "requested_deletion",
        createdAt: tsA,
      },
      {
        id: "00000000-0000-4000-8000-0000000000e4",
        actionType: "unhidden",
        createdAt: tsEarlierOverlap,
      },
    ];
    for (const decision of ["deny", "approve"] as const) {
      let unhideCalls = 0;
      let inboxCalls = 0;
      let auditCalls = 0;
      let checkedCompetingReq = false;
      let checkedCompetingAction = false;
      const claimedStatuses: string[] = [];
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      const { db: txDb } = withTrackedTransactions(handle.db);
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        const q = parseNeonBody(init);
        if (
          q.query.includes('select "target_type"') &&
          q.query.includes('from "deletion_requests"')
        ) {
          return Promise.resolve(
            neonJson(
              [["discussion", DISC_A_ID, "spam", USER_B_ID, "pending", tsA]],
              [
                { name: "target_type", dataTypeID: PG_TEXT },
                { name: "target_id", dataTypeID: PG_TEXT },
                { name: "reason", dataTypeID: PG_TEXT },
                { name: "requested_by_user_id", dataTypeID: PG_TEXT },
                { name: "status", dataTypeID: PG_TEXT },
                { name: "created_at", dataTypeID: PG_TIMESTAMPTZ },
              ],
            ),
          );
        }
        if (q.query.includes('select "id" from "deletion_requests"')) {
          checkedCompetingReq = true;
          return Promise.resolve(
            neonJson(evalCompetingReqProbe(q, validLegacyReqRows), [
              { name: "id", dataTypeID: PG_TEXT },
            ]),
          );
        }
        if (q.query.includes('select "id" from "moderation_actions"')) {
          checkedCompetingAction = true;
          return Promise.resolve(
            neonJson(evalCompetingActionProbe(q, validLegacyActionRows), [
              { name: "id", dataTypeID: PG_TEXT },
            ]),
          );
        }
        if (q.query.includes('from "discussions"') && q.query.includes('inner join "users"')) {
          return Promise.resolve(
            neonJson(
              [
                [
                  DOCO_A_ID,
                  7,
                  "Broken link",
                  "body",
                  null,
                  0,
                  false,
                  tsLegacySkew,
                  USER_A_ID,
                  "alice",
                  "Alice",
                  null,
                ],
              ],
              [
                { name: "doco_id", dataTypeID: PG_TEXT },
                { name: "number", dataTypeID: PG_INT4 },
                { name: "title", dataTypeID: PG_TEXT },
                { name: "body_text", dataTypeID: PG_TEXT },
                { name: "redacted_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "edit_count", dataTypeID: PG_INT4 },
                { name: "is_redacted", dataTypeID: PG_BOOL },
                { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
                { name: "created_by_user_id", dataTypeID: PG_TEXT },
                { name: "handle", dataTypeID: PG_TEXT },
                { name: "display_name", dataTypeID: PG_TEXT },
                { name: "deleted_at", dataTypeID: PG_TIMESTAMPTZ },
              ],
            ),
          );
        }
        if (q.query.includes('from "docos"')) {
          return Promise.resolve(
            neonJson(
              [["docolin", "docolin", "docs/intro.md", "docs"]],
              [
                { name: "slug", dataTypeID: PG_TEXT },
                { name: "slug", dataTypeID: PG_TEXT },
                { name: "path_in_source", dataTypeID: PG_TEXT },
                { name: "subpath", dataTypeID: PG_TEXT },
              ],
            ),
          );
        }
        if (
          q.query.includes(
            '"hidden_by_user_id", "hidden_reason", "hidden_until" from "discussions"',
          ) &&
          q.query.includes("for no key update")
        ) {
          return Promise.resolve(
            neonJson(
              [
                [
                  DISC_A_ID,
                  DOCO_A_ID,
                  7,
                  "Broken link",
                  USER_A_ID,
                  tsLegacySkew,
                  USER_B_ID,
                  "spam",
                  null,
                ],
              ],
              LOCKED_DISC_FIELDS,
            ),
          );
        }
        if (q.query.includes('from "discussion_replies"')) {
          return Promise.resolve(neonJson([], [{ name: "id", dataTypeID: PG_TEXT }]));
        }
        if (isStrictClaimQuery(q, REQ_A)) {
          claimedStatuses.push(String(q.params[0]));
          return Promise.resolve(
            neonJson([[REQ_A]], [{ name: "id", dataTypeID: PG_TEXT }], "UPDATE"),
          );
        }
        if (q.query.includes('update "discussions"')) unhideCalls += 1;
        if (q.query.includes('insert into "inbox_messages"')) inboxCalls += 1;
        if (q.query.includes('insert into "moderation_actions"')) auditCalls += 1;
        return Promise.resolve(neonJson([], [], "UPDATE"));
      };

      const res = await runWithDb(txDb, () =>
        decision === "deny"
          ? denyDeletion({ requestId: REQ_A, actorUserId: OWNER_ADMIN_ID, notes: "looks fine" })
          : approveDeletion({ requestId: REQ_A, actorUserId: OWNER_ADMIN_ID, notes: "confirmed" }),
      );
      await handle.close();

      expect(res.ok).toBe(true);
      expect(checkedCompetingReq).toBe(true);
      expect(checkedCompetingAction).toBe(true);
      expect(claimedStatuses).toEqual([decision === "deny" ? "denied" : "approved"]);
      expect(unhideCalls).toBe(decision === "deny" ? 1 : 0);
      expect(auditCalls).toBe(1);
      expect(inboxCalls).toBe(1);
      if (decision === "deny" && res.ok) {
        expect(res.purgeUrls?.length ?? 0).toBeGreaterThan(0);
      }
    }
  });

  it("resolves dependent editHistoryTargets inside fileDeletionRequest's transaction and rolls back on failure", async () => {
    const runDelete = async (
      failRepliesQuery: boolean,
    ): Promise<{
      result: unknown;
      threw: boolean;
      tx: TxTracker;
      queries: RecordedQuery[];
      insertedInboxParams: unknown[][];
    }> => {
      const queries: RecordedQuery[] = [];
      const insertedInboxParams: unknown[][] = [];
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      const { db: txDb, tx } = withTrackedTransactions(handle.db);
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        const q = parseNeonBody(init);
        q.inTx = tx.inTx;
        queries.push(q);
        if (
          q.query.includes(
            '"hidden_by_user_id", "hidden_reason", "hidden_until" from "discussions"',
          ) &&
          q.query.includes("for no key update")
        ) {
          return Promise.resolve(
            neonJson(
              [[DISC_A_ID, DOCO_A_ID, 7, "Broken link", USER_A_ID, null, null, null, null]],
              LOCKED_DISC_FIELDS,
            ),
          );
        }
        if (
          q.query.includes(
            'select "id", "doco_id", "number", "title", "created_by_user_id", "hidden_at", "hidden_until" from "discussions"',
          )
        ) {
          return Promise.resolve(
            neonJson(
              [[DISC_A_ID, DOCO_A_ID, 7, "Broken link", USER_A_ID, null, null]],
              RESOLVE_DISC_FIELDS,
            ),
          );
        }
        if (q.query.includes('from "docos"')) {
          return Promise.resolve(
            neonJson([[OWNER_ADMIN_ID]], [{ name: "admin_user_id", dataTypeID: PG_TEXT }]),
          );
        }
        if (q.query.includes('insert into "deletion_requests"')) {
          return Promise.resolve(
            neonJson([[REQUEST_ID]], [{ name: "id", dataTypeID: PG_TEXT }], "INSERT"),
          );
        }
        if (q.query.includes('insert into "inbox_messages"')) {
          insertedInboxParams.push(q.params);
          return Promise.resolve(neonJson([], [], "INSERT"));
        }
        if (q.query.includes('from "discussion_replies"')) {
          if (failRepliesQuery) return Promise.reject(new Error("simulated neon read failure"));
          return Promise.resolve(
            neonJson([[REPLY_A1_ID], [REPLY_A2_ID]], [{ name: "id", dataTypeID: PG_TEXT }]),
          );
        }
        return Promise.resolve(neonJson([], [], "UPDATE"));
      };

      let result: unknown;
      let threw = false;
      try {
        result = await runWithDb(txDb, () =>
          fileDeletionRequest({
            targetType: "discussion",
            targetId: DISC_A_ID.toUpperCase(),
            scope: { kind: "discussion", discussionId: DISC_A_ID },
            reason: "spam",
            details: "",
            user: { id: OWNER_ADMIN_ID, isPlatformAdmin: false },
            targetUrl: "/docolin/docolin/intro/discussions/7-broken-link",
          }),
        );
      } catch {
        threw = true;
      }
      await handle.close();
      return { result, threw, tx, queries, insertedInboxParams };
    };

    const okRun = await runDelete(false);
    expect(okRun.threw).toBe(false);
    expect(okRun.tx.commits).toBe(1);
    expect(okRun.result).toEqual({
      ok: true,
      hidden: true,
      wasDiscussion: true,
      discussionRef: { number: 7, title: "Broken link" },
      editHistoryTargets: [
        { kind: "discussion", id: DISC_A_ID },
        { kind: "reply", id: REPLY_A1_ID },
        { kind: "reply", id: REPLY_A2_ID },
      ],
    });
    const replyLookup = okRun.queries.find((q) => q.query.includes('from "discussion_replies"'));
    expect(replyLookup?.inTx).toBe(true);
    expect(okRun.queries.map((q) => q.inTx).lastIndexOf(true)).toBe(okRun.queries.length - 1);
    expect(okRun.insertedInboxParams).toHaveLength(1);
    expect(okRun.insertedInboxParams[0]).toContain(DISC_A_ID);

    const failRun = await runDelete(true);
    expect(failRun.threw).toBe(true);
    expect(failRun.tx.commits).toBe(0);
    expect(failRun.tx.rollbacks).toBe(1);
  });
});

describe("discussion action scoping, row locking, and visibility guards", () => {
  it("filters hidden discussions out of getDiscussionRef, setDiscussionStatus, setAnswer, and setPinned (including post-preflight hide)", async () => {
    const queries: RecordedQuery[] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      queries.push(parseNeonBody(init));
      return Promise.resolve(neonJson([], []));
    };
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const { db: txDb } = withTrackedTransactions(handle.db);
    await runWithDb(txDb, async () => {
      expect(await getDiscussionRef(DOCO_A_ID, 7)).toBeNull();
      expect(
        await setDiscussionStatus({
          discussionId: DISC_A_ID,
          status: "closed",
          userId: USER_A_ID,
          canModerate: true,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
      expect(
        await setAnswer({
          discussionId: DISC_A_ID,
          replyId: null,
          userId: USER_A_ID,
          canModerate: true,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
      expect(
        await setPinned({
          discussionId: DISC_A_ID,
          pinned: true,
          canModerate: true,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
    });
    await handle.close();

    expect(queries).toHaveLength(4);
    for (const q of queries) {
      expect(q.query).toContain('"discussions"."hidden_at" is null');
      expect(q.query).toContain('"discussions"."hidden_until"');
    }

    // Post-preflight hide interleaving: preflight SELECT sees visible discussion,
    // then staff hides before UPDATE/locked reply check -> returns not_found with no mutation.
    const interleaveQueries: RecordedQuery[] = [];
    const interleaveHandle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const { db: interleaveDb } = withTrackedTransactions(interleaveHandle.db);
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      interleaveQueries.push(q);
      // setDiscussionStatus preflight SELECT -> visible
      if (
        q.query.includes('select "created_by_user_id" from "discussions"') &&
        !q.query.includes("for no key update")
      ) {
        return Promise.resolve(
          neonJson([[USER_A_ID]], [{ name: "created_by_user_id", dataTypeID: PG_TEXT }]),
        );
      }
      // setDiscussionStatus guarded UPDATE -> 0 rows because discussion was hidden in between
      if (q.query.includes('update "discussions"') && q.query.includes("returning")) {
        return Promise.resolve(neonJson([], [{ name: "id", dataTypeID: PG_TEXT }], "UPDATE"));
      }
      // setAnswer locked discussion -> visible, locked reply -> 0 rows (hidden concurrently)
      if (
        q.query.includes('select "created_by_user_id" from "discussions"') &&
        q.query.includes("for no key update")
      ) {
        return Promise.resolve(
          neonJson([[USER_A_ID]], [{ name: "created_by_user_id", dataTypeID: PG_TEXT }]),
        );
      }
      return Promise.resolve(neonJson([], []));
    };
    await runWithDb(interleaveDb, async () => {
      expect(
        await setDiscussionStatus({
          discussionId: DISC_A_ID,
          status: "resolved",
          userId: USER_A_ID,
          canModerate: false,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
      expect(
        await setAnswer({
          discussionId: DISC_A_ID,
          replyId: REPLY_A1_ID,
          userId: USER_A_ID,
          canModerate: false,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
    });
    await interleaveHandle.close();

    const statusUpdate = interleaveQueries.find((q) => q.query.includes('update "discussions"'));
    expect(statusUpdate?.query).toContain('"discussions"."hidden_at" is null');
    expect(statusUpdate?.query).not.toContain('"answered_reply_id"');
    const answerLocks = interleaveQueries.filter((q) => q.query.includes("for no key update"));
    expect(answerLocks).toHaveLength(2);
    expect(answerLocks[0]?.query).toContain('from "discussions"');
    expect(answerLocks[1]?.query).toContain('from "discussion_replies"');
  });

  it("locks edited rows FOR NO KEY UPDATE in parent-to-child order and serializes with concurrent redaction/hide", async () => {
    // 1. Concurrent redaction: FOR NO KEY UPDATE locks discussions then discussion_replies,
    //    observes the post-redaction body, and archives only the scrubbed text.
    const redactQueries: RecordedQuery[] = [];
    const handle1 = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const { db: txDb1 } = withTrackedTransactions(handle1.db);
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      redactQueries.push(q);
      if (q.query.includes('from "discussions"') && q.query.includes("for no key update")) {
        return Promise.resolve(neonJson([[DISC_A_ID]], [{ name: "id", dataTypeID: PG_TEXT }]));
      }
      if (q.query.includes('from "discussion_replies"') && q.query.includes("for no key update")) {
        return Promise.resolve(
          neonJson(
            [[REPLY_A1_ID, USER_A_ID, "[redacted by staff]", "markdown"]],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "created_by_user_id", dataTypeID: PG_TEXT },
              { name: "body_text", dataTypeID: PG_TEXT },
              { name: "body_format", dataTypeID: PG_TEXT },
            ],
          ),
        );
      }
      return Promise.resolve(neonJson([], [], "INSERT"));
    };

    const editedAfterRedact = await runWithDb(txDb1, () =>
      editReply({
        discussionId: DISC_A_ID,
        replyId: REPLY_A1_ID,
        bodyText: "new author text",
        userId: USER_A_ID,
      }),
    );
    await handle1.close();

    expect(editedAfterRedact).toEqual({ ok: true, id: REPLY_A1_ID });
    const parentLockIdx = redactQueries.findIndex(
      (q) => q.query.includes('from "discussions"') && q.query.includes("for no key update"),
    );
    const replyLockIdx = redactQueries.findIndex(
      (q) => q.query.includes('from "discussion_replies"') && q.query.includes("for no key update"),
    );
    expect(parentLockIdx).toBeGreaterThanOrEqual(0);
    expect(replyLockIdx).toBeGreaterThan(parentLockIdx);
    expect(redactQueries[parentLockIdx]?.query).toContain('"discussions"."hidden_at" is null');
    expect(redactQueries[replyLockIdx]?.query).toContain(
      '"discussion_replies"."hidden_at" is null',
    );
    const historyInsert = redactQueries.find((q) =>
      q.query.includes('insert into "discussion_reply_edits"'),
    );
    expect(historyInsert?.params).toContain("[redacted by staff]");

    // 2. Concurrent hide or cross-thread reply -> FOR NO KEY UPDATE returns 0 rows, zero writes.
    //    If editReply dropped the discussion_id predicate, the mock returns REPLY_B1_ID and fails.
    const hiddenQueries: RecordedQuery[] = [];
    const handle2 = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const { db: txDb2 } = withTrackedTransactions(handle2.db);
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      hiddenQueries.push(q);
      if (
        q.query.includes('select "id" from "discussions"') &&
        q.query.includes("for no key update")
      ) {
        return Promise.resolve(neonJson([[DISC_A_ID]], [{ name: "id", dataTypeID: PG_TEXT }]));
      }
      if (q.query.includes('from "discussion_replies"') && q.query.includes("for no key update")) {
        const scopesToParent =
          q.query.includes('"discussion_replies"."id" = $1') &&
          q.query.includes('"discussion_replies"."discussion_id" = $2') &&
          q.params[0] === REPLY_B1_ID &&
          q.params[1] === DISC_A_ID;
        if (!scopesToParent) {
          return Promise.resolve(
            neonJson(
              [[REPLY_B1_ID, USER_A_ID, "foreign reply body", "markdown"]],
              [
                { name: "id", dataTypeID: PG_TEXT },
                { name: "created_by_user_id", dataTypeID: PG_TEXT },
                { name: "body_text", dataTypeID: PG_TEXT },
                { name: "body_format", dataTypeID: PG_TEXT },
              ],
            ),
          );
        }
        return Promise.resolve(neonJson([], []));
      }
      return Promise.resolve(neonJson([], []));
    };
    const [crossReply, hiddenDisc] = await runWithDb(txDb2, async () => [
      await editReply({
        discussionId: DISC_A_ID,
        replyId: REPLY_B1_ID,
        bodyText: "updated",
        userId: USER_A_ID,
      }),
      await editDiscussion({
        discussionId: DISC_A_ID,
        title: "Updated",
        bodyText: "updated",
        userId: USER_A_ID,
      }),
    ]);
    await handle2.close();

    expect(crossReply).toEqual({ ok: false, reason: "not_found" });
    expect(hiddenDisc).toEqual({ ok: false, reason: "not_found" });
    expect(hiddenQueries.some((q) => q.query.toLowerCase().startsWith("insert"))).toBe(false);
    expect(hiddenQueries.some((q) => q.query.toLowerCase().startsWith("update"))).toBe(false);
    expect(hiddenQueries.every((q) => q.query.includes("for no key update"))).toBe(true);
    const crossReplyQuery = hiddenQueries.find((q) =>
      q.query.includes('from "discussion_replies"'),
    );
    expect(crossReplyQuery?.query).toContain('"discussion_replies"."discussion_id" = $2');
    expect(crossReplyQuery?.params.slice(0, 2)).toEqual([REPLY_B1_ID, DISC_A_ID]);
    expect(hiddenQueries[2]?.query).toContain('"discussions"."hidden_at" is null');
  });

  it("uses embargo-aware replyIsVisible and discussionIsVisible in toggleReaction", async () => {
    const queries: RecordedQuery[] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      queries.push(q);
      if (q.query.includes('from "discussion_replies"')) {
        // Reply with expired embargo matches replyIsVisible() + discussionIsVisible().
        return Promise.resolve(neonJson([[REPLY_A1_ID]], [{ name: "id", dataTypeID: PG_TEXT }]));
      }
      if (q.query.includes('insert into "discussion_reactions"')) {
        return Promise.resolve(
          neonJson(
            [["00000000-0000-4000-8000-0000000000ff"]],
            [{ name: "id", dataTypeID: PG_TEXT }],
          ),
        );
      }
      return Promise.resolve(neonJson([], []));
    };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      const replyOk = await toggleReaction({
        discussionId: DISC_A_ID,
        replyId: REPLY_A1_ID.toUpperCase(),
        emoji: "+1",
        userId: USER_A_ID,
      });
      expect(replyOk).toBe(true);

      // Hidden parent discussion for OP reaction (replyId: null) -> false.
      const hiddenOp = await toggleReaction({
        discussionId: DISC_B_ID,
        replyId: null,
        emoji: "+1",
        userId: USER_A_ID,
      });
      expect(hiddenOp).toBe(false);
    });
    await handle.close();

    const replyCheck = queries.find((q) => q.query.includes('from "discussion_replies"'));
    expect(replyCheck?.query).toContain('inner join "discussions"');
    expect(replyCheck?.query).toContain('"discussion_replies"."hidden_until"');
    expect(replyCheck?.query).toContain('"discussions"."hidden_until"');
    const opCheck = queries.find((q) => q.query.includes('from "discussions"'));
    expect(opCheck?.query).toContain('"discussions"."hidden_until"');
  });

  it("rejects non-UUID replyId in editReply, toggleReaction, and setAnswer without throwing", async () => {
    const queries: RecordedQuery[] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      queries.push(q);
      if (q.query.includes('from "discussions"')) {
        return Promise.resolve(
          neonJson([[USER_A_ID]], [{ name: "created_by_user_id", dataTypeID: PG_TEXT }]),
        );
      }
      return Promise.resolve(neonJson([], []));
    };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      expect(
        await editReply({
          discussionId: DISC_A_ID,
          replyId: "not-a-uuid",
          bodyText: "hi",
          userId: USER_A_ID,
        }),
      ).toEqual({ ok: false, reason: "not_found" });

      expect(
        await toggleReaction({
          discussionId: DISC_A_ID,
          replyId: "not-a-uuid",
          emoji: "+1",
          userId: USER_A_ID,
        }),
      ).toBe(false);

      expect(
        await setAnswer({
          discussionId: DISC_A_ID,
          replyId: "not-a-uuid",
          userId: USER_A_ID,
          canModerate: false,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
    });
    await handle.close();

    expect(queries).toHaveLength(0);
  });

  it("rejects already-hidden replies/edits (and concurrent staff hides) in submitReport and fileDeletionRequest", async () => {
    const hiddenTs = "2026-05-01T00:00:00.000Z";
    const hiddenCases = [
      {
        label: "staff-hidden reply on visible discussion",
        targetType: "discussion_reply" as const,
        targetId: REPLY_A1_ID,
        row: [
          REPLY_A1_ID,
          DOCO_A_ID,
          DISC_A_ID,
          7,
          "Broken link",
          USER_A_ID,
          hiddenTs,
          null,
          null,
          null,
        ],
        fields: RESOLVE_REPLY_FIELDS,
      },
      {
        label: "visible edit row under staff-hidden reply",
        targetType: "discussion_reply_edit" as const,
        targetId: REPLY_EDIT_A1_ID,
        row: [
          REPLY_EDIT_A1_ID,
          DOCO_A_ID,
          DISC_A_ID,
          7,
          "Broken link",
          USER_A_ID,
          REPLY_A1_ID,
          null,
          null,
          hiddenTs,
          null,
          null,
          null,
        ],
        fields: RESOLVE_REPLY_EDIT_FIELDS,
      },
      {
        label: "staff-hidden discussion edit on visible discussion",
        targetType: "discussion_edit" as const,
        targetId: EDIT_A1_ID,
        row: [
          EDIT_A1_ID,
          DOCO_A_ID,
          7,
          "Broken link",
          USER_A_ID,
          DISC_A_ID,
          hiddenTs,
          null,
          null,
          null,
        ],
        fields: RESOLVE_DISC_EDIT_FIELDS,
      },
    ];

    for (const c of hiddenCases) {
      const queries: RecordedQuery[] = [];
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        queries.push(parseNeonBody(init));
        return Promise.resolve(neonJson([c.row], c.fields));
      };
      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      await runWithDb(handle.db, async () => {
        expect(
          await submitReport({
            targetType: c.targetType,
            targetId: c.targetId,
            scope: { kind: "discussion", discussionId: DISC_A_ID },
            reportedByUserId: USER_B_ID,
            reason: "spam",
            details: "",
          }),
        ).toEqual({ ok: false, reason: "not_found" });

        expect(
          await fileDeletionRequest({
            targetType: c.targetType,
            targetId: c.targetId,
            scope: { kind: "discussion", discussionId: DISC_A_ID },
            reason: "author_request",
            details: "",
            user: { id: USER_A_ID, isPlatformAdmin: false },
          }),
        ).toEqual({ ok: false, reason: "not_found" });
      });
      await handle.close();

      expect(queries).toHaveLength(2);
      expect(queries.every((q) => q.query.toLowerCase().startsWith("select"))).toBe(true);
    }

    // Concurrent staff hide: visible before tx, hidden once tx locks parent -> child FOR NO KEY UPDATE -> 0 writes.
    const raceQueries: RecordedQuery[] = [];
    const raceHandle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const { db: raceDb } = withTrackedTransactions(raceHandle.db);
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      raceQueries.push(q);
      if (q.query.includes('from "discussion_replies" inner join "discussions"')) {
        return Promise.resolve(
          neonJson(
            [
              [
                REPLY_A1_ID,
                DOCO_A_ID,
                DISC_A_ID,
                7,
                "Broken link",
                USER_A_ID,
                null,
                null,
                null,
                null,
              ],
            ],
            RESOLVE_REPLY_FIELDS,
          ),
        );
      }
      if (q.query.includes('select "discussion_id" from "discussion_replies"')) {
        return Promise.resolve(
          neonJson([[DISC_A_ID]], [{ name: "discussion_id", dataTypeID: PG_TEXT }]),
        );
      }
      if (q.query.includes('from "discussions"') && q.query.includes("for no key update")) {
        return Promise.resolve(
          neonJson(
            [[DISC_A_ID, DOCO_A_ID, 7, "Broken link", null, null]],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "doco_id", dataTypeID: PG_TEXT },
              { name: "number", dataTypeID: PG_INT4 },
              { name: "title", dataTypeID: PG_TEXT },
              { name: "hidden_at", dataTypeID: PG_TIMESTAMPTZ },
              { name: "hidden_until", dataTypeID: PG_TIMESTAMPTZ },
            ],
          ),
        );
      }
      if (q.query.includes('from "discussion_replies"') && q.query.includes("for no key update")) {
        return Promise.resolve(
          neonJson(
            [[REPLY_A1_ID, DISC_A_ID, USER_A_ID, hiddenTs, OWNER_ADMIN_ID, "spam", null]],
            LOCKED_REPLY_FIELDS,
          ),
        );
      }
      if (q.query.includes('from "docos"')) {
        return Promise.resolve(
          neonJson([[OWNER_ADMIN_ID]], [{ name: "admin_user_id", dataTypeID: PG_TEXT }]),
        );
      }
      return Promise.resolve(neonJson([], []));
    };

    const raceRes = await runWithDb(raceDb, () =>
      fileDeletionRequest({
        targetType: "discussion_reply",
        targetId: REPLY_A1_ID,
        scope: { kind: "discussion", discussionId: DISC_A_ID },
        reason: "author_request",
        details: "",
        user: { id: USER_A_ID, isPlatformAdmin: false },
      }),
    );
    await raceHandle.close();

    expect(raceRes).toEqual({ ok: false, reason: "not_found" });
    const lockQueries = raceQueries.filter((q) => q.query.includes("for no key update"));
    expect(lockQueries).toHaveLength(2);
    expect(lockQueries[0]?.query).toContain('from "discussions"');
    expect(lockQueries[1]?.query).toContain('from "discussion_replies"');
    expect(raceQueries.every((q) => q.query.toLowerCase().startsWith("select"))).toBe(true);
  });

  it("rejects cross-thread targets in submitReport and fileDeletionRequest with zero writes", async () => {
    const crossThreadCases = [
      {
        targetType: "discussion" as const,
        targetId: DISC_B_ID,
        row: [DISC_B_ID, DOCO_A_ID, 8, "Other", USER_B_ID, null, null],
        fields: RESOLVE_DISC_FIELDS,
      },
      {
        targetType: "discussion_reply" as const,
        targetId: REPLY_B1_ID,
        row: [REPLY_B1_ID, DOCO_A_ID, DISC_B_ID, 8, "Other", USER_B_ID, null, null, null, null],
        fields: RESOLVE_REPLY_FIELDS,
      },
      {
        targetType: "discussion_edit" as const,
        targetId: EDIT_B1_ID,
        row: [EDIT_B1_ID, DOCO_A_ID, 8, "Other", USER_B_ID, DISC_B_ID, null, null, null, null],
        fields: RESOLVE_DISC_EDIT_FIELDS,
      },
      {
        targetType: "discussion_reply_edit" as const,
        targetId: REPLY_EDIT_B1_ID,
        row: [
          REPLY_EDIT_B1_ID,
          DOCO_A_ID,
          DISC_B_ID,
          8,
          "Other",
          USER_B_ID,
          REPLY_B1_ID,
          null,
          null,
          null,
          null,
          null,
          null,
        ],
        fields: RESOLVE_REPLY_EDIT_FIELDS,
      },
      {
        targetType: "version" as const,
        targetId: VERSION_A1_ID,
        row: [VERSION_A1_ID, DOCO_A_ID, USER_B_ID],
        fields: [
          { name: "id", dataTypeID: PG_TEXT },
          { name: "doco_id", dataTypeID: PG_TEXT },
          { name: "created_by_user_id", dataTypeID: PG_TEXT },
        ],
      },
    ];

    for (const c of crossThreadCases) {
      const queries: RecordedQuery[] = [];
      neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
        queries.push(parseNeonBody(init));
        return Promise.resolve(neonJson([c.row], c.fields));
      };

      const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
      await runWithDb(handle.db, async () => {
        const reportRes = await submitReport({
          targetType: c.targetType,
          targetId: c.targetId,
          scope: { kind: "discussion", discussionId: DISC_A_ID },
          reportedByUserId: USER_A_ID,
          reason: "spam",
          details: "",
          targetUrl: "/docolin/docolin/intro/discussions/7-broken-link",
        });
        expect(reportRes).toEqual({ ok: false, reason: "not_found" });

        const deleteRes = await fileDeletionRequest({
          targetType: c.targetType,
          targetId: c.targetId,
          scope: { kind: "discussion", discussionId: DISC_A_ID },
          reason: "spam",
          details: "",
          user: { id: OWNER_ADMIN_ID, isPlatformAdmin: true },
          targetUrl: "/docolin/docolin/intro/discussions/7-broken-link",
        });
        expect(deleteRes).toEqual({ ok: false, reason: "not_found" });
      });
      await handle.close();

      expect(queries).toHaveLength(2);
      expect(queries.every((q) => q.query.toLowerCase().startsWith("select"))).toBe(true);
    }
  });

  it("exercises thread route actions: blocks cross-thread editReply/report/requestDeletion, writes #comment anchor, and purges reply histories plus renamed slug on discussion deletion", async () => {
    const queries: RecordedQuery[] = [];
    const inboxInserts: unknown[][] = [];
    const purge = setupPurgeCapture();
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const { db: txDb } = withTrackedTransactions(handle.db);

    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      queries.push(q);
      if (q.query.includes('from "projects"')) {
        return Promise.resolve(
          neonJson(
            [makeProjectDocoRow(DOCO_A_ID, "docs/intro.md", VERSION_A1_ID)],
            PROJECT_DOCO_FIELDS,
          ),
        );
      }
      if (q.query.includes('select "id", "number", "title" from "discussions"')) {
        return Promise.resolve(
          neonJson(
            [[DISC_A_ID, 7, "Broken link"]],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "number", dataTypeID: PG_INT4 },
              { name: "title", dataTypeID: PG_TEXT },
            ],
          ),
        );
      }
      if (
        q.query.includes('select "id" from "discussions"') &&
        q.query.includes("for no key update")
      ) {
        return Promise.resolve(neonJson([[DISC_A_ID]], [{ name: "id", dataTypeID: PG_TEXT }]));
      }
      if (
        q.query.includes(
          'select "id", "doco_id", "number", "title", "created_by_user_id", "hidden_at", "hidden_by_user_id", "hidden_reason", "hidden_until" from "discussions"',
        ) &&
        q.query.includes("for no key update")
      ) {
        // Simulate a concurrent rename committed between actionContext ("Broken link")
        // and the locked read inside fileDeletionRequest ("Fixed link").
        return Promise.resolve(
          neonJson(
            [[DISC_A_ID, DOCO_A_ID, 7, "Fixed link", USER_A_ID, null, null, null, null]],
            LOCKED_DISC_FIELDS,
          ),
        );
      }
      if (
        q.query.includes(
          'select "id", "doco_id", "number", "title", "created_by_user_id", "hidden_at", "hidden_until" from "discussions"',
        )
      ) {
        return Promise.resolve(
          neonJson(
            [[DISC_A_ID, DOCO_A_ID, 7, "Broken link", USER_A_ID, null, null]],
            RESOLVE_DISC_FIELDS,
          ),
        );
      }
      if (q.query.includes('from "discussion_replies"')) {
        // editReply checks discussion_id = DISC_A_ID -> REPLY_B1_ID returns 0 rows.
        // If the parent predicate were dropped, returning the foreign reply makes the test fail.
        if (q.query.includes("for no key update")) {
          const scopesToParent =
            q.query.includes('"discussion_replies"."id" = $1') &&
            q.query.includes('"discussion_replies"."discussion_id" = $2') &&
            q.params[0] === REPLY_B1_ID &&
            q.params[1] === DISC_A_ID;
          if (!scopesToParent) {
            return Promise.resolve(
              neonJson(
                [[REPLY_B1_ID, OWNER_ADMIN_ID, "foreign reply body", "markdown"]],
                [
                  { name: "id", dataTypeID: PG_TEXT },
                  { name: "created_by_user_id", dataTypeID: PG_TEXT },
                  { name: "body_text", dataTypeID: PG_TEXT },
                  { name: "body_format", dataTypeID: PG_TEXT },
                ],
              ),
            );
          }
          return Promise.resolve(neonJson([], []));
        }
        // listAffectedEditHistoryTargets for DISC_A_ID
        if (
          q.query.includes('"discussion_replies"."discussion_id" = $1') &&
          q.params[0] === DISC_A_ID
        ) {
          return Promise.resolve(
            neonJson([[REPLY_A1_ID], [REPLY_A2_ID]], [{ name: "id", dataTypeID: PG_TEXT }]),
          );
        }
        // resolveTarget("discussion_reply", ...)
        const targetId = typeof q.params[0] === "string" ? q.params[0].toLowerCase() : "";
        if (targetId === REPLY_A1_ID) {
          return Promise.resolve(
            neonJson(
              [
                [
                  REPLY_A1_ID,
                  DOCO_A_ID,
                  DISC_A_ID,
                  7,
                  "Broken link",
                  USER_B_ID,
                  null,
                  null,
                  null,
                  null,
                ],
              ],
              RESOLVE_REPLY_FIELDS,
            ),
          );
        }
        if (targetId === REPLY_B1_ID) {
          return Promise.resolve(
            neonJson(
              [[REPLY_B1_ID, DOCO_A_ID, DISC_B_ID, 8, "Other", USER_B_ID, null, null, null, null]],
              RESOLVE_REPLY_FIELDS,
            ),
          );
        }
      }
      if (q.query.includes('from "docos"')) {
        return Promise.resolve(
          neonJson([[OWNER_ADMIN_ID]], [{ name: "admin_user_id", dataTypeID: PG_TEXT }]),
        );
      }
      if (q.query.includes('from "reports"') && q.query.includes("count(")) {
        return Promise.resolve(neonJson([[0]], [{ name: "count", dataTypeID: PG_INT4 }]));
      }
      if (q.query.includes('from "reports"')) {
        return Promise.resolve(neonJson([], [{ name: "id", dataTypeID: PG_TEXT }]));
      }
      if (q.query.includes('insert into "deletion_requests"')) {
        return Promise.resolve(
          neonJson([[REQUEST_ID]], [{ name: "id", dataTypeID: PG_TEXT }], "INSERT"),
        );
      }
      if (q.query.includes('insert into "inbox_messages"')) {
        inboxInserts.push(q.params);
        return Promise.resolve(neonJson([], [], "INSERT"));
      }
      return Promise.resolve(neonJson([], [], "UPDATE"));
    };

    const locals = { dbUser: { id: OWNER_ADMIN_ID, isPlatformAdmin: true } };
    const params = {
      org: "docolin",
      project: "docolin",
      path: "intro",
      ref: "7-broken-link",
    };

    let caughtRedirect: unknown;
    await runWithDb(txDb, async () => {
      // Cross-thread editReply -> 404 via route wiring (discussionId: ctx.disc.id).
      const crossEdit = await threadActions.editReply({
        request: formRequest({ replyId: REPLY_B1_ID, body: "hijack" }),
        params,
        locals,
        platform: purge.platform,
      } as never);
      expect(isActionFailure(crossEdit) && crossEdit.status === 404).toBe(true);

      // Cross-thread report & requestDeletion -> 404, zero purges.
      const crossReport = await threadActions.report({
        request: formRequest({
          targetType: "discussion_reply",
          targetId: REPLY_B1_ID,
          reason: "spam",
          details: "",
        }),
        params,
        locals,
      } as never);
      expect(isActionFailure(crossReport) && crossReport.status === 404).toBe(true);

      const crossDel = await threadActions.requestDeletion({
        request: formRequest({
          targetType: "discussion_reply",
          targetId: REPLY_B1_ID,
          reason: "spam",
          details: "",
        }),
        params,
        locals,
        platform: purge.platform,
      } as never);
      expect(isActionFailure(crossDel) && crossDel.status === 404).toBe(true);
      expect(purge.purgedUrls).toHaveLength(0);

      // Same-thread reply report -> records canonical #comment-<replyId> link_url.
      const okReport = await threadActions.report({
        request: formRequest({
          targetType: "discussion_reply",
          targetId: REPLY_A1_ID.toUpperCase(),
          reason: "spam",
          details: "",
        }),
        params,
        locals,
      } as never);
      expect(okReport).toEqual({ action: "report", ok: true });

      // Same-thread discussion deletion -> purges old & renamed thread HTML/raw, list, discussion + reply edit histories, redirects to list.
      try {
        await threadActions.requestDeletion({
          request: formRequest({
            targetType: "discussion",
            targetId: DISC_A_ID,
            reason: "spam",
            details: "",
          }),
          params,
          locals,
          platform: purge.platform,
        } as never);
      } catch (err) {
        caughtRedirect = err;
      }
    });
    await purge.flush();
    await handle.close();

    // Canonical #comment-<replyId> deep link on reply report inbox notification.
    expect(inboxInserts[0]).toContain(
      `/docolin/docolin/intro/discussions/7-broken-link#comment-${REPLY_A1_ID}`,
    );

    // Redirect to canonical discussions list after hiding the discussion itself.
    expect(isRedirect(caughtRedirect)).toBe(true);
    if (isRedirect(caughtRedirect)) {
      expect(caughtRedirect.status).toBe(303);
      expect(caughtRedirect.location).toBe("/docolin/docolin/intro/discussions");
    }

    // Actual Cloudflare purge payload includes preflight slug, post-lock renamed slug (HTML + raw), list, discussion edits, and dependent reply edits.
    expect(purge.purgedUrls).toContain(
      "https://docolin.com/docolin/docolin/intro/discussions/7-broken-link",
    );
    expect(purge.purgedUrls).toContain(
      "https://docolin.com/raw/docolin/docolin/intro/discussions/7-broken-link",
    );
    expect(purge.purgedUrls).toContain(
      "https://docolin.com/docolin/docolin/intro/discussions/7-fixed-link",
    );
    expect(purge.purgedUrls).toContain(
      "https://docolin.com/raw/docolin/docolin/intro/discussions/7-fixed-link",
    );
    expect(purge.purgedUrls).toContain("https://docolin.com/docolin/docolin/intro/discussions");
    expect(purge.purgedUrls).toContain(
      `https://docolin.com/api/discussions/edits/discussion/${DISC_A_ID}`,
    );
    expect(purge.purgedUrls).toContain(
      `https://docolin.com/api/discussions/edits/reply/${REPLY_A1_ID}`,
    );
    expect(purge.purgedUrls).toContain(
      `https://docolin.com/api/discussions/edits/reply/${REPLY_A2_ID}`,
    );
    const lockedReplyEdit = queries.find(
      (q) => q.query.includes('from "discussion_replies"') && q.query.includes("for no key update"),
    );
    expect(lockedReplyEdit?.query).toContain('"discussion_replies"."discussion_id" = $2');
    expect(lockedReplyEdit?.params.slice(0, 2)).toEqual([REPLY_B1_ID, DISC_A_ID]);
    expect(queries.some((q) => q.query.includes('"discussion_replies"."discussion_id"'))).toBe(
      true,
    );
  });

  it("purges intermediate slug URLs when a concurrent rename commits before editDiscussion locks the row", async () => {
    const queries: RecordedQuery[] = [];
    const purge = setupPurgeCapture();
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    const { db: txDb } = withTrackedTransactions(handle.db);
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      queries.push(q);
      if (q.query.includes('from "projects"')) {
        return Promise.resolve(
          neonJson(
            [makeProjectDocoRow(DOCO_A_ID, "docs/intro.md", VERSION_A1_ID)],
            PROJECT_DOCO_FIELDS,
          ),
        );
      }
      if (q.query.includes('select "id", "number", "title" from "discussions"')) {
        // Preflight actionContext sees title A ("Broken link").
        return Promise.resolve(
          neonJson(
            [[DISC_A_ID, 7, "Broken link"]],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "number", dataTypeID: PG_INT4 },
              { name: "title", dataTypeID: PG_TEXT },
            ],
          ),
        );
      }
      if (
        q.query.includes(
          'select "created_by_user_id", "title", "body_text", "body_format" from "discussions"',
        ) &&
        q.query.includes("for no key update")
      ) {
        // Concurrent rename committed title B ("Intermediate title") before editDiscussion locked the row.
        return Promise.resolve(
          neonJson(
            [[USER_A_ID, "Intermediate title", "old body", "markdown"]],
            [
              { name: "created_by_user_id", dataTypeID: PG_TEXT },
              { name: "title", dataTypeID: PG_TEXT },
              { name: "body_text", dataTypeID: PG_TEXT },
              { name: "body_format", dataTypeID: PG_TEXT },
            ],
          ),
        );
      }
      return Promise.resolve(neonJson([], [], "UPDATE"));
    };

    const res = await runWithDb(txDb, () =>
      threadActions.editDiscussion({
        request: formRequest({ title: "Final title", body: "updated body" }),
        params: {
          org: "docolin",
          project: "docolin",
          path: "intro",
          ref: "7-broken-link",
        },
        locals: { dbUser: { id: USER_A_ID, isPlatformAdmin: false } },
        platform: purge.platform,
      } as never),
    );
    await purge.flush();
    await handle.close();

    expect(res).toEqual({ action: "editDiscussion", ok: true });
    // HTML + raw URLs for preflight (A), committed intermediate (B), and new (C) titles are all purged.
    expect(purge.purgedUrls).toContain(
      "https://docolin.com/docolin/docolin/intro/discussions/7-broken-link",
    );
    expect(purge.purgedUrls).toContain(
      "https://docolin.com/raw/docolin/docolin/intro/discussions/7-broken-link",
    );
    expect(purge.purgedUrls).toContain(
      "https://docolin.com/docolin/docolin/intro/discussions/7-intermediate-title",
    );
    expect(purge.purgedUrls).toContain(
      "https://docolin.com/raw/docolin/docolin/intro/discussions/7-intermediate-title",
    );
    expect(purge.purgedUrls).toContain(
      "https://docolin.com/docolin/docolin/intro/discussions/7-final-title",
    );
    expect(purge.purgedUrls).toContain(
      "https://docolin.com/raw/docolin/docolin/intro/discussions/7-final-title",
    );
    expect(purge.purgedUrls).toContain(
      `https://docolin.com/api/discussions/edits/discussion/${DISC_A_ID}`,
    );
  });
});

describe("doco viewer action scoping and canonical @versionNumber links", () => {
  it("rejects versions belonging to a different doco in the same project across all four actions", async () => {
    const queries: RecordedQuery[] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      queries.push(q);
      if (q.query.includes('from "projects"')) {
        return Promise.resolve(
          neonJson(
            [makeProjectDocoRow(DOCO_A_ID, "docs/intro.md", VERSION_A1_ID)],
            PROJECT_DOCO_FIELDS,
          ),
        );
      }
      if (q.query.includes('from "versions"')) {
        return Promise.resolve(
          neonJson(
            [],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "version_number", dataTypeID: PG_INT4 },
            ],
          ),
        );
      }
      return Promise.resolve(neonJson([], []));
    };

    const params = { org: "docolin", project: "docolin", path: "intro" };
    const locals = { dbUser: { id: OWNER_ADMIN_ID, isPlatformAdmin: true } };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      const reportRes = await docoActions.report({
        request: formRequest({
          targetType: "version",
          targetId: VERSION_B1_ID,
          reason: "spam",
          details: "",
        }),
        params,
        locals,
      } as never);
      expect(isActionFailure(reportRes) && reportRes.status === 404).toBe(true);

      const delRes = await docoActions.requestDeletion({
        request: formRequest({
          targetType: "version",
          targetId: VERSION_B1_ID,
          reason: "spam",
          details: "",
        }),
        params,
        locals,
      } as never);
      expect(isActionFailure(delRes) && delRes.status === 404).toBe(true);

      const stampRes = await docoActions.stamp({
        request: formRequest({ versionId: VERSION_B1_ID, outcome: "worked" }),
        params,
        locals,
        getClientAddress: () => "127.0.0.1",
      } as never);
      expect(isActionFailure(stampRes) && stampRes.status === 404).toBe(true);

      const retractRes = await docoActions.retract({
        request: formRequest({ versionId: VERSION_B1_ID, stampId: STAMP_ID }),
        params,
        locals,
      } as never);
      expect(isActionFailure(retractRes) && retractRes.status === 404).toBe(true);
    });
    await handle.close();

    const versionChecks = queries.filter((q) => q.query.includes('from "versions"'));
    expect(versionChecks).toHaveLength(4);
    for (const q of versionChecks) {
      expect(q.query).toContain('"versions"."doco_id"');
      expect(q.params).toContain(DOCO_A_ID);
      expect(q.params).toContain(VERSION_B1_ID);
    }
    expect(queries.every((q) => q.query.toLowerCase().startsWith("select"))).toBe(true);
  });

  it("distinguishes pinned @ref vs unversioned versions and stores canonical @versionNumber notification links", async () => {
    const queries: RecordedQuery[] = [];
    const inboxInserts: unknown[][] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      queries.push(q);
      // Explicit @ref CTE: distinguish version_tag = 'v2.0' / version_number = 2 from latest.
      if (q.query.includes("matched_doco")) {
        if (q.query.includes('"versions"."version_tag" = $') && q.params.includes("v2.0")) {
          return Promise.resolve(
            neonJson(
              [makeDocoVersionRow(DOCO_A_ID, VERSION_A2_ID, "docs/intro.md", 2, "v2.0")],
              DOCO_VERSION_FIELDS,
            ),
          );
        }
        if (
          q.query.includes('"versions"."version_number" = $') &&
          q.params.some((p) => p === 2 || p === "2")
        ) {
          return Promise.resolve(
            neonJson(
              [makeDocoVersionRow(DOCO_A_ID, VERSION_A2_ID, "docs/intro.md", 2, "v2.0")],
              DOCO_VERSION_FIELDS,
            ),
          );
        }
        return Promise.resolve(neonJson([], DOCO_VERSION_FIELDS));
      }
      // Unversioned doco lookup (latest is VERSION_A2_ID = v6, historical is VERSION_A1_ID = v5).
      if (q.query.includes('from "projects"')) {
        return Promise.resolve(
          neonJson(
            [makeProjectDocoRow(DOCO_A_ID, "docs/intro.md", VERSION_A2_ID)],
            PROJECT_DOCO_FIELDS,
          ),
        );
      }
      if (q.query.includes('select "id", "version_number" from "versions"')) {
        const reqVersion = typeof q.params[0] === "string" ? q.params[0].toLowerCase() : "";
        if (reqVersion === VERSION_A1_ID && q.params[1] === DOCO_A_ID) {
          return Promise.resolve(
            neonJson(
              [[VERSION_A1_ID, 5]],
              [
                { name: "id", dataTypeID: PG_TEXT },
                { name: "version_number", dataTypeID: PG_INT4 },
              ],
            ),
          );
        }
        return Promise.resolve(
          neonJson(
            [],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "version_number", dataTypeID: PG_INT4 },
            ],
          ),
        );
      }
      if (q.query.includes('select "id", "doco_id", "created_by_user_id" from "versions"')) {
        const vid = typeof q.params[0] === "string" ? q.params[0].toLowerCase() : "";
        return Promise.resolve(
          neonJson(
            [[vid, DOCO_A_ID, USER_B_ID]],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "doco_id", dataTypeID: PG_TEXT },
              { name: "created_by_user_id", dataTypeID: PG_TEXT },
            ],
          ),
        );
      }
      if (q.query.includes('from "reports"') && q.query.includes("count(")) {
        return Promise.resolve(neonJson([[0]], [{ name: "count", dataTypeID: PG_INT4 }]));
      }
      if (q.query.includes('from "reports"')) {
        return Promise.resolve(neonJson([], [{ name: "id", dataTypeID: PG_TEXT }]));
      }
      if (q.query.includes('insert into "inbox_messages"')) {
        inboxInserts.push(q.params);
        return Promise.resolve(neonJson([], [], "INSERT"));
      }
      if (q.query.includes('insert into "stamps"')) {
        return Promise.resolve(
          neonJson([[STAMP_ID]], [{ name: "id", dataTypeID: PG_TEXT }], "INSERT"),
        );
      }
      return Promise.resolve(neonJson([], [], "INSERT"));
    };

    const locals = { dbUser: { id: USER_A_ID, isPlatformAdmin: false } };
    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      // 1. Pinned @2 URL rejects mismatched v1 version ID.
      const wrongStamp = await docoActions.stamp({
        request: formRequest({ versionId: VERSION_A1_ID, outcome: "worked" }),
        params: { org: "docolin", project: "docolin", path: "intro@2" },
        locals,
        getClientAddress: () => "127.0.0.1",
      } as never);
      expect(isActionFailure(wrongStamp) && wrongStamp.status === 404).toBe(true);

      // 2. Pinned @v2.0 tag URL accepts v2 and writes canonical @2 inbox link_url (not @v2.0).
      const tagReport = await docoActions.report({
        request: formRequest({
          targetType: "version",
          targetId: VERSION_A2_ID.toUpperCase(),
          reason: "spam",
          details: "",
        }),
        params: { org: "docolin", project: "docolin", path: "intro@v2.0" },
        locals,
      } as never);
      expect(tagReport).toEqual({ action: "report", ok: true });

      // 3. Unversioned URL reporting historical v5 writes canonical @5 inbox link_url (not latest).
      const histReport = await docoActions.report({
        request: formRequest({
          targetType: "version",
          targetId: VERSION_A1_ID,
          reason: "spam",
          details: "",
        }),
        params: { org: "docolin", project: "docolin", path: "intro" },
        locals,
      } as never);
      expect(histReport).toEqual({ action: "report", ok: true });

      // 4. Exact pinned @2 stamp stores canonical lowercase UUID.
      const okStamp = await docoActions.stamp({
        request: formRequest({ versionId: VERSION_A2_ID.toUpperCase(), outcome: "worked" }),
        params: { org: "docolin", project: "docolin", path: "intro@2" },
        locals,
        getClientAddress: () => "127.0.0.1",
      } as never);
      expect(okStamp).toEqual({ action: "stamp", ok: true, stampId: STAMP_ID });
    });
    await handle.close();

    expect(inboxInserts).toHaveLength(2);
    expect(inboxInserts[0]).toContain("/docolin/docolin/intro@2");
    expect(inboxInserts[1]).toContain("/docolin/docolin/intro@5");
    const stampInserts = queries.filter((q) => q.query.includes('insert into "stamps"'));
    expect(stampInserts).toHaveLength(1);
    expect(stampInserts[0]?.params).toContain(VERSION_A2_ID);
  });

  it("supports bare project-root index URLs (with canonical index@N report link) and rejects malformed UUIDs without querying Postgres", async () => {
    const queries: RecordedQuery[] = [];
    const inboxInserts: unknown[][] = [];
    neonConfig.fetchFunction = (_input: unknown, init?: RequestInit) => {
      const q = parseNeonBody(init);
      queries.push(q);
      if (q.query.includes('from "projects"')) {
        return Promise.resolve(
          neonJson(
            [makeProjectDocoRow(DOCO_A_ID, "docs/index.md", VERSION_A1_ID)],
            PROJECT_DOCO_FIELDS,
          ),
        );
      }
      if (q.query.includes('select "id", "version_number" from "versions"')) {
        return Promise.resolve(
          neonJson(
            [[VERSION_A1_ID, 1]],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "version_number", dataTypeID: PG_INT4 },
            ],
          ),
        );
      }
      if (q.query.includes('select "id", "doco_id", "created_by_user_id" from "versions"')) {
        return Promise.resolve(
          neonJson(
            [[VERSION_A1_ID, DOCO_A_ID, USER_B_ID]],
            [
              { name: "id", dataTypeID: PG_TEXT },
              { name: "doco_id", dataTypeID: PG_TEXT },
              { name: "created_by_user_id", dataTypeID: PG_TEXT },
            ],
          ),
        );
      }
      if (q.query.includes('from "reports"') && q.query.includes("count(")) {
        return Promise.resolve(neonJson([[0]], [{ name: "count", dataTypeID: PG_INT4 }]));
      }
      if (q.query.includes('from "reports"')) {
        return Promise.resolve(neonJson([], [{ name: "id", dataTypeID: PG_TEXT }]));
      }
      if (q.query.includes('insert into "inbox_messages"')) {
        inboxInserts.push(q.params);
        return Promise.resolve(neonJson([], [], "INSERT"));
      }
      if (q.query.includes('insert into "stamps"')) {
        return Promise.resolve(
          neonJson([[STAMP_ID]], [{ name: "id", dataTypeID: PG_TEXT }], "INSERT"),
        );
      }
      return Promise.resolve(neonJson([], [], "INSERT"));
    };

    const params = { org: "docolin", project: "docolin", path: "" };
    const locals = { dbUser: { id: USER_A_ID, isPlatformAdmin: false } };

    const handle = createRequestDb(() => "postgresql://user:pass@example.neon.tech/db");
    await runWithDb(handle.db, async () => {
      const badVersion = await docoActions.stamp({
        request: formRequest({ versionId: "not-a-uuid", outcome: "worked" }),
        params,
        locals,
        getClientAddress: () => "127.0.0.1",
      } as never);
      expect(isActionFailure(badVersion) && badVersion.status === 404).toBe(true);
      expect(queries).toHaveLength(0);

      const okIndex = await docoActions.stamp({
        request: formRequest({ versionId: VERSION_A1_ID, outcome: "worked" }),
        params,
        locals,
        getClientAddress: () => "127.0.0.1",
      } as never);
      expect(okIndex).toEqual({ action: "stamp", ok: true, stampId: STAMP_ID });

      const indexReport = await docoActions.report({
        request: formRequest({
          targetType: "version",
          targetId: VERSION_A1_ID,
          reason: "spam",
          details: "",
        }),
        params,
        locals,
      } as never);
      expect(indexReport).toEqual({ action: "report", ok: true });

      const badStamp = await docoActions.retract({
        request: formRequest({ versionId: VERSION_A1_ID, stampId: "not-a-uuid" }),
        params,
        locals,
      } as never);
      expect(isActionFailure(badStamp) && badStamp.status === 400).toBe(true);
    });
    await handle.close();

    expect(inboxInserts).toHaveLength(1);
    expect(inboxInserts[0]).toContain("/docolin/docolin/index@1");
    expect(queries.some((q) => q.query.includes('from "stamps"'))).toBe(false);
    const projectQuery = queries.find((q) => q.query.includes('from "projects"'));
    expect(projectQuery?.params).toContain("index.md");
  });
});
