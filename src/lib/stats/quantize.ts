import { TAXONOMY_ROOTS_LIST } from "../reserved-handles";
import {
  SCROLL_BUCKETS,
  READ_TIME_BUCKETS,
  clients,
  referrers,
  ranks,
  surfaces,
} from "./dimensions";
import type { BreakdownKey, QuantizedBreakdown } from "./types";

export const PARENT_OF = {
  scroll_depth: "pageViews",
  read_time: "pageViews",
  referrer_category: "pageViews",
  "search_run.surface": "searches",
  "search_run.kind": "searches",
  "search_zero.kind": "searchZeros",
  "search_click.rank": "searchClicks",
  "mcp_tool_call.tool": null,
  "mcp_connect.client": null,
} as const satisfies Record<BreakdownKey, string | null>;
const kinds = [...TAXONOMY_ROOTS_LIST, "other"];
export const categories: Record<BreakdownKey, readonly string[]> = {
  scroll_depth: SCROLL_BUCKETS,
  read_time: READ_TIME_BUCKETS,
  referrer_category: referrers,
  "search_run.surface": surfaces,
  "search_run.kind": kinds,
  "search_zero.kind": kinds,
  "search_click.rank": ranks,
  "mcp_tool_call.tool": ["lookup", "search", "browse_kind", "fetch", "list_discussions", "verify"],
  "mcp_connect.client": clients,
};
export const metrics = Object.keys(PARENT_OF) as BreakdownKey[];
export const cohorts: Record<BreakdownKey, string> = {
  scroll_depth: "leave",
  read_time: "leave",
  referrer_category: "ref",
  "search_run.surface": "search",
  "search_run.kind": "search",
  "search_zero.kind": "search_zero",
  "search_click.rank": "search_click",
  "mcp_tool_call.tool": "mcp",
  "mcp_connect.client": "mcp_connect",
};
export function applicable(scope: string, key: BreakdownKey): boolean {
  return (
    scope === "site" ||
    PARENT_OF[key] === "pageViews" ||
    (scope === "project" && key === "search_click.rank")
  );
}
export function quantize(
  metric: BreakdownKey,
  raw: Record<string, number>,
  maxChild = 0,
): Omit<QuantizedBreakdown, "asOfDay"> | null {
  const domain = categories[metric];
  let total = 0,
    tail = 0;
  const entries: { key: string | null; count: number }[] = [];
  for (const key of Object.keys(raw).sort()) {
    const n = raw[key];
    if (!Number.isSafeInteger(n) || n < 0 || !domain.includes(key)) return null;
    total += n;
    if (n >= 25) entries.push({ key, count: n - (n % 25) });
    else tail += n;
  }
  if (total < 75 || total - maxChild < 25) return null;
  if (tail >= 25) entries.push({ key: null, count: tail - (tail % 25) });
  let sum = entries.reduce((s, e) => s + e.count, 0);
  while (sum > total - 25) {
    // Ascending name order and the final unnamed entry implement the tie break.
    const largest = entries.reduce((a, b) => (a.count > b.count ? a : b));
    largest.count -= 25;
    sum -= 25;
  }
  const buckets = entries.flatMap((e) =>
    e.key !== null && e.count ? [{ key: e.key, count: e.count }] : [],
  );
  const other = entries.find((e) => e.key === null && e.count > 0)?.count ?? null;
  if (
    buckets.length + Number(other !== null) < 2 ||
    sum - (other ?? 0) + 24 * domain.length <= total
  )
    return null;
  return { buckets, other };
}
