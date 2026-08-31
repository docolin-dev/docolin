import type { AnalyticsEvent } from "./events";

// The reader-action event names live here, apart from the rest of the event taxonomy, so the
// client stats view can import the list without pulling in events.ts. A privacy/content blocker
// rejects a client request for a module whose path reads like "analytics/events", which would
// break the stats page in dev; this module's name does not trip those filters. The full taxonomy
// (events.ts) stays server- and edge-only.

/**
 * The reader-action events. They fold into the single "actions" metric on the stats page and are
 * shown together as one breakdown. The rollup, the read path, the daily series, and the UI all
 * derive from this list, so the metric lists cannot drift apart. A new action still needs its own
 * case in `beaconDataPoint`, which would otherwise drop it, and a label in the stats view.
 */
export const ACTION_EVENTS = [
  "code_copy",
  "markdown_copy",
  "raw_view",
  "page_edit",
  "source_view",
  "discussion_open",
  "chart_copy",
  "page_next",
  "page_prev",
] as const satisfies readonly AnalyticsEvent[];
