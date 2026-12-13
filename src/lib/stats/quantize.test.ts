import { test, expect } from "bun:test";
import { metrics, categories, quantize } from "./quantize";
import { partial, skipCohort } from "./degradation";
test("every metric respects closed categories, reserve, strict slack and dominance", () => {
  for (const key of metrics) {
    const domain = categories[key];
    const input = { [domain[0]]: 50, [domain[1]]: 25 };
    expect(quantize(key, input, 51)).toBeNull();
    expect(quantize(key, input, 50)?.buckets.map((b) => b.count)).toEqual([25, 25]);
    expect(quantize(key, { ...input, [domain[0]]: 49 })).toBeNull();
    expect(quantize(key, { ...input, unknown: 50 })).toBeNull();
    expect(quantize(key, { [domain[0]]: 76 }, 74)).toBeNull();
    for (let i = 0; i < 200; i++) {
      const raw = Object.fromEntries(domain.map((k, j) => [k, (i * 13 + j * 37) % 127]));
      const published = quantize(key, raw);
      if (!published) continue;
      const named = published.buckets.reduce((n, b) => n + b.count, 0),
        total = Object.values(raw).reduce((a, b) => a + b, 0);
      if (
        named + (published.other ?? 0) > total - 25 ||
        named + 24 * domain.length <= total ||
        published.buckets.length + Number(!!published.other) < 2 ||
        published.buckets.some((b) => b.count % 25 || b.count > raw[b.key])
      )
        throw Error(key);
    }
  }
  expect(quantize("search_run.surface", { palette: 49, hero: 49, search: 24 })).toBeNull();
});
test("partial coverage flags are field specific", () => {
  expect(partial(["browser_ingest_unhealthy"], "mcp")).toBe(false);
  expect(partial(["mcp_batch_truncated"], "versions")).toBe(false);
  expect(partial(["cohort_hll_subjects"], "readers")).toBe(false);
  expect(skipCohort(["cohort_hll_subjects"], "search_click.rank")).toBe(true);
  expect(skipCohort(["mcp_batch_truncated"], "mcp_tool_call.tool")).toBe(true);
});
