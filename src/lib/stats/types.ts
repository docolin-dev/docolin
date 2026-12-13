export type ReaderAction =
  | "code_copy"
  | "markdown_copy"
  | "raw_view"
  | "page_edit"
  | "source_view"
  | "discussion_open"
  | "chart_copy"
  | "page_next"
  | "page_prev";

export type ReferrerCategory =
  | "direct"
  | "search"
  | "ai_assistant"
  | "social"
  | "code_host"
  | "other_site";

export type BreakdownKey =
  | "scroll_depth"
  | "read_time"
  | "referrer_category"
  | "search_run.surface"
  | "search_run.kind"
  | "search_zero.kind"
  | "search_click.rank"
  | "mcp_tool_call.tool"
  | "mcp_connect.client";

export interface QuantizedBreakdown {
  asOfDay: string; // Per-metric snapshot publication day
  buckets: { key: string; count: number }[]; // Lower bounds ("at least N")
  other: number | null;
}

export type BreakdownOmissionReason =
  | "below_floor"
  | "pending_cohort"
  | "suppressed_guard"
  | "suppressed_dominance"
  | "not_applicable";

export type DayCoverage = "settled" | "gap" | "outside_coverage";

export type VersionMetric = "pageViews" | "reads" | "aiFetches" | "actions";
export interface DailyVersionStats {
  day: string;
  versions: { versionId: string; n: number }[] | null;
}

export interface DailyPoint {
  /** A rounded single-day estimate. Null includes days below the disclosure threshold. */
  uniqueReaders: number | null;
  day: string;
  coverage: DayCoverage;
  /* Normative markers indicating which fields on this day are partial lower bounds (see §5.2 table). */
  degradedClasses: string[];
  unverifiedSlots: number;
  failedSlots: number;
  /* Null when coverage !== "settled"; 0 means observed settled zero ONLY when no covering marker is in degradedClasses. */
  pageViews: number | null;
  reads: number | null;
  aiFetches: number | null;
  actions: number | null;
  actionCounts: Record<ReaderAction, number> | null;
  searches?: number | null; // site-only
  searchZeros?: number | null; // site-only
  searchImpressions: number | null;
  searchClicks: number | null;
}

export type UniqueEstimateResult =
  | {
      status: "published";
      count: number;
      effectiveWindowDays?: number;
      clampedToYearStart?: boolean;
      incomplete: boolean;
      lostDays: number;
      degradedDays: number;
    }
  | { status: "below_floor"; minReaders: 25; minReads: 25 }
  | { status: "unavailable"; reason: "not_started" | "missing_coverage" | "key_continuity_lost" };

export interface EvidenceVersion {
  versionId: string;
  versionNumber: number;
  versionTag: string | null;
  publishedDay: string;
  score: number | null;
}
export interface PublicSubjectStats {
  evidence?: {
    title: string;
    latest: EvidenceVersion;
    versions: EvidenceVersion[];
    totalStamps: number;
    outcomes: { worked: number; workedWithCaveats: number; didNotWork: number };
    sources: { web: number; agent: number };
  };
  schemaVersion: 1;
  scope: "site" | "project" | "doco";
  asOfDay: string | null;
  collectionStartDay: string | null;
  breakdownsStartDay: string | null;
  settledDaysTotal: number;
  lostDaysTotal: number;
  incompleteDaysTotal: number;
  missingDays90d: string[];

  totals: {
    status: "published" | "no_settled_days";
    // Union of settled-day flags plus "missing_day" for gaps from collectionStartDay
    // through asOfDay. A missing day makes all lifetime counts lower bounds.
    degradedClasses: string[];
    pageViews: number;
    reads: number;
    aiFetches: number;
    actions: number;
    actionCounts: Record<ReaderAction, number>;
    searches?: number; // site-only
    searchZeros?: number; // site-only
    searchImpressions: number;
    searchClicks: number;
  };

  dailySeries: DailyPoint[];
  dailyVersions?: Record<VersionMetric, DailyVersionStats[]>;

  byVersionPolicy?: { maxVersions: 50; order: "most_recent_created_at_desc" };
  // Lifetime browser and MCP flags use the "versions" and "mcp" mappings
  // in degradation.ts. Both are true for a missing day.
  byVersionBrowserDegraded?: boolean;
  byVersionMcpDegraded?: boolean;
  byVersionDegraded?: boolean;
  byVersion?: {
    versionId: string;
    pageViews: number;
    reads: number;
    aiFetches: number;
    actions: number;
  }[];

  pangoHistory?: {
    observedThroughDay: string | null;
    missingDays: string[];
    points: { versionId: string; day: string; score: number | null; stampCount: number }[];
  };

  uniques: {
    windows: Record<7 | 30 | 90, UniqueEstimateResult>;
    byYear: { year: number; result: UniqueEstimateResult }[];
  };

  breakdowns:
    | {
        status: "published";
        quantizationStep: 25;
        reservedSlack: 25;
        metrics: Partial<Record<BreakdownKey, QuantizedBreakdown>>;
        omittedReasons: Partial<Record<BreakdownKey, BreakdownOmissionReason>>;
      }
    | { status: "pending_cohort"; minCohortEvents: 25; minCohortNetworks: 25 }
    | { status: "below_floor"; minReaders: 25; minReads: 25 }
    | { status: "unavailable"; reason: "not_started" | "missing_coverage" | "system_error" };
}
