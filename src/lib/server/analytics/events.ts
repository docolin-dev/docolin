import { z } from "zod";
import { TAXONOMY_ROOTS_LIST } from "../../reserved-handles";
import {
  actions,
  clients,
  referrers,
  ranks,
  surfaces,
  SCROLL_BUCKETS,
  READ_TIME_BUCKETS,
} from "../../stats/dimensions";
import { verifyToken, type Keys } from "../analytics-token";
import type { Batch, Counter, Subject, Group } from "./accumulator/admission";

const token = z.string().length(91);
const searchToken = z.string().length(68);
const kind = z.enum([...TAXONOMY_ROOTS_LIST, "other"]);
const browser = z
  .array(
    z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("view"), token, referrer: z.enum(referrers).optional() }),
      z.strictObject({ type: z.literal("read"), token }),
      z.strictObject({ type: z.literal("action"), token, action: z.enum(actions) }),
      z.strictObject({
        type: z.literal("leave"),
        token,
        scroll: z.enum(SCROLL_BUCKETS),
        time: z.enum(READ_TIME_BUCKETS),
      }),
      z.strictObject({
        type: z.literal("search_run"),
        surface: z.enum(surfaces),
        kind,
        zero: z.boolean(),
      }),
      z.strictObject({ type: z.literal("search_click"), token: searchToken, rank: z.enum(ranks) }),
      z.strictObject({ type: z.literal("search_impression"), token: searchToken }),
    ]),
  )
  .min(1)
  .max(25);
const site = { scope: "site", subjectId: "" } as const;
function subjects(docoId: string, projectId: string): Subject[] {
  return [site, { scope: "project", subjectId: projectId }, { scope: "doco", subjectId: docoId }];
}
function counters(
  subjects: Subject[],
  cls: Counter["class"],
  metric: string,
  bucket = "",
): Counter[] {
  return subjects.map(({ scope, subjectId }) => ({
    class: cls,
    subjectType: scope,
    subjectId,
    metric,
    bucket,
    n: 1,
  }));
}
function cohort(scopes: Subject[], suffix: string): Group["views"] {
  return scopes.map((s) => ({ ...s, scope: s.scope + "_" + suffix }));
}
function create(
  source: Batch["source"],
  addressKey: string | null,
): Batch & { views: Subject[]; groups: Group[] } {
  const groups: Group[] = [],
    views: Subject[] = [],
    items: Counter[] = [];
  return { source, addressKey, counters: items, views, groups };
}
export function browserBatch(raw: unknown, keys: Keys, address: string | null): Batch | null {
  const input = browser.safeParse(raw);
  if (!input.success) return null;
  const batch = create("browser", address);
  for (const e of input.data) {
    if (e.type === "search_run") {
      const items = [
        ...counters([site], "search", "search_run"),
        ...counters([site], "search_breakdowns", "search_run.surface", e.surface),
        ...counters([site], "search_breakdowns", "search_run.kind", e.kind),
      ];
      const views = cohort([site], "search");
      if (e.zero) {
        items.push(
          ...counters([site], "search", "search_zero"),
          ...counters([site], "search_breakdowns", "search_zero.kind", e.kind),
        );
        views.push(...cohort([site], "search_zero"));
      }
      batch.groups.push({ items, views });
      continue;
    }
    const ids = verifyToken(
      e.type === "search_click" || e.type === "search_impression" ? "search" : "analytics",
      e.token,
      keys,
    );
    if (!ids) return null;
    const scopes = subjects(ids.docoId, ids.projectId);
    if (e.type === "search_click" || e.type === "search_impression") {
      const items = counters(scopes, "search", e.type);
      if (e.type === "search_click") {
        const parents = scopes.slice(0, 2);
        items.push(...counters(parents, "search_breakdowns", "search_click.rank", e.rank));
        batch.groups.push({ items, views: cohort(parents, "search_click") });
      } else batch.counters.push(...items);
      continue;
    }
    if (e.type === "leave") {
      batch.groups.push({
        items: [
          ...counters(scopes, "doco_breakdowns", "scroll_depth", e.scroll),
          ...counters(scopes, "doco_breakdowns", "read_time", e.time),
        ],
        views: cohort(scopes, "leave"),
      });
      continue;
    }
    if (e.type === "view") {
      batch.views.push(...scopes);
      if (e.referrer)
        batch.groups.push({
          items: counters(scopes, "doco_breakdowns", "referrer_category", e.referrer),
          views: cohort(scopes, "ref"),
        });
    }
    if (!ids.versionId) return null;
    const metric = e.type === "view" ? "page_views" : e.type === "read" ? "reads" : "actions",
      bucket = e.type === "action" ? e.action : "";
    batch.counters.push(...counters(scopes, "doco_headlines", metric, bucket), {
      class: "doco_versions",
      subjectType: "doco_version",
      subjectId: ids.versionId,
      metric,
      bucket,
      n: 1,
    });
  }
  return batch;
}
export interface McpEvent {
  tool?: string;
  client?: unknown;
  doco?: { docoId: string; versionId: string; projectId: string };
}
export function mcpBatch(events: McpEvent[], address: string | null): Batch {
  const batch = create("mcp", address);
  for (const e of events.slice(0, 25)) {
    if (e.doco) {
      const { docoId, projectId, versionId } = e.doco;
      batch.counters.push(...counters(subjects(docoId, projectId), "mcp", "ai_fetches"), {
        class: "mcp",
        subjectType: "doco_version",
        subjectId: versionId,
        metric: "ai_fetches",
        bucket: "",
        n: 1,
      });
    }
    if (e.tool) {
      if (
        !["lookup", "search", "browse_kind", "fetch", "list_discussions", "verify"].includes(e.tool)
      )
        continue;
      batch.groups.push({
        items: counters([site], "mcp_breakdowns", "mcp_tool_call.tool", e.tool),
        views: cohort([site], "mcp"),
      });
    } else {
      const name = typeof e.client === "string" ? e.client.toLowerCase().slice(0, 64) : "";
      const client =
        clients.find((c) => name === c || name.startsWith(c + "-") || name.startsWith(c + " ")) ??
        "other";
      batch.groups.push({
        items: counters([site], "mcp_breakdowns", "mcp_connect.client", client),
        views: cohort([site], "mcp_connect"),
      });
    }
  }
  return { ...batch, truncated: events.length > 25 };
}
