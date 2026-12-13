export const actions = [
  "code_copy",
  "markdown_copy",
  "raw_view",
  "page_edit",
  "source_view",
  "discussion_open",
  "chart_copy",
  "page_next",
  "page_prev",
] as const;
export const referrers = [
  "direct",
  "search",
  "ai_assistant",
  "social",
  "code_host",
  "other_site",
] as const;
export const surfaces = ["palette", "hero", "search"] as const;
export const ranks = ["1", "2", "3", "4", "5", "6-10", "11-20", "21+"] as const;
export const clients = [
  "claude",
  "cursor",
  "chatgpt",
  "codex",
  "vscode",
  "windsurf",
  "zed",
  "other",
] as const;
export const SCROLL_BUCKETS = ["0-25", "25-50", "50-75", "75-100"] as const;
export type ScrollBucket = (typeof SCROLL_BUCKETS)[number];

/**
 * Buckets a reading-progress fraction (0..1). Boundaries belong to the higher bucket, so a
 * reader who reached exactly a quarter of the page is counted as having passed it.
 * Out-of-range input clamps and NaN takes the bottom bucket, rather than either throwing: this
 * runs on a public, unauthenticated write path.
 */
export function scrollBucket(progress: number): ScrollBucket {
  // NaN compares false against every bound, so it would fall through to the TOP bucket unless it
  // is caught first. The infinities do belong in the ladder, which clamps them at either end.
  if (Number.isNaN(progress) || progress < 0.25) return "0-25";
  if (progress < 0.5) return "25-50";
  if (progress < 0.75) return "50-75";
  return "75-100";
}

export const READ_TIME_BUCKETS = [
  "<20s",
  "20-60s",
  "1-3m",
  "3-10m",
  "10-30m",
  "30-60m",
  ">1h",
] as const;
export type ReadTimeBucket = (typeof READ_TIME_BUCKETS)[number];

/**
 * How long a reader has to stay for the visit to count as a read rather than a bounce. The
 * bottom of the read-time ladder and the threshold `trackDwell` fires on, so the two figures
 * cannot disagree about what a read is.
 */
export const READ_THRESHOLD_MS = 20_000;

/**
 * Buckets active-visible dwell time in milliseconds.
 *
 * The ladder runs past an hour because readers work along with a guide rather than just reading
 * it, so one top bucket would hide the difference between a reference and a tutorial.
 */
export function readTimeBucket(activeMs: number): ReadTimeBucket {
  if (Number.isNaN(activeMs) || activeMs < READ_THRESHOLD_MS) return "<20s";
  if (activeMs < 60_000) return "20-60s";
  if (activeMs < 180_000) return "1-3m";
  if (activeMs < 600_000) return "3-10m";
  if (activeMs < 1_800_000) return "10-30m";
  if (activeMs < 3_600_000) return "30-60m";
  return ">1h";
}
