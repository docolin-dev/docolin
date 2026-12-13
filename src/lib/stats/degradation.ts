import type { BreakdownKey } from "./types";
const universal = [
  "missing_day",
  "write_budget_exceeded",
  "partial_ingest_outage",
  "ingest_unverified",
];
const secondary = [...universal, "staged_cap_exceeded", "non_headline_write_budget_exceeded"];
const browser = "browser_ingest_unhealthy";
const fields = {
  headlines: [...universal, browser, "doco_headlines"],
  search: [...secondary, browser, "search"],
  mcp: [...secondary, "mcp", "mcp_batch_truncated"],
  versions: [...secondary, browser, "doco_versions"],
  readers: [...universal, browser, "hll_subjects"],
};
export function partial(classes: string[], field: keyof typeof fields): boolean {
  return classes.some((c) => fields[field].includes(c));
}
export function skipCohort(classes: string[], metric: BreakdownKey): boolean {
  const prefix = metric.startsWith("search_")
    ? "search"
    : metric.startsWith("mcp_")
      ? "mcp"
      : "doco";
  return (
    classes.some((c) =>
      [
        ...secondary,
        "cohort_hll_subjects",
        "breakdowns_pruned_before_commit",
        prefix + "_breakdowns",
      ].includes(c),
    ) || (prefix === "doco" ? classes.includes(browser) : partial(classes, prefix))
  );
}
