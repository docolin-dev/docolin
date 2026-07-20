import { ANALYTICS_EVENTS, VERSION_BREAKDOWN_EVENTS, type AnalyticsEvent } from "./events";
import { joinKeyParts } from "./key-separator";

const VERSION_BREAKDOWN_EVENT_SET = new Set<string>(VERSION_BREAKDOWN_EVENTS);

export interface WaeCounterRow {
  event: string;
  docoId: string;
  projectId: string;
  surface: string;
  uaClass: string;
  botFamily: string;
  tool: string;
  clientFamily: string;
  host: string;
  bucket: string;
  country: string;
  locale: string;
  versionId: string;
  n: number;
}

export interface DocoRollupContext {
  projectId: string;
  kindPath: string;
  versionIds: ReadonlySet<string>;
}

export interface CounterRollupRow {
  subjectType: "doco" | "project" | "kind" | "site";
  subjectId: string;
  metric: string;
  bucket: string;
  n: number;
}

function isEvent(value: string): value is AnalyticsEvent {
  return (ANALYTICS_EVENTS as readonly string[]).includes(value);
}

function metricBuckets(
  row: WaeCounterRow,
  isKnownVersion: boolean,
): { metric: string; bucket: string }[] {
  const metrics = [{ metric: row.event, bucket: "" }];
  const add = (dimension: string, bucket: string): void => {
    if (bucket.length > 0) metrics.push({ metric: `${row.event}.${dimension}`, bucket });
  };

  if (isKnownVersion && VERSION_BREAKDOWN_EVENT_SET.has(row.event)) {
    add("version", row.versionId);
  }

  switch (row.event) {
    case "page_request":
      add("ua_class", row.uaClass);
      add("bot_family", row.botFamily);
      break;
    case "raw_fetch":
      add("ua_class", row.uaClass);
      add("bot_family", row.botFamily);
      break;
    case "page_geo":
      add("country", row.country);
      add("locale", row.locale);
      break;
    case "referrer":
      add("host", row.host);
      break;
    case "mcp_impression":
    case "mcp_tool_call":
      add("tool", row.tool);
      break;
    case "mcp_connect":
      add("client", row.clientFamily);
      break;
    case "search_impression":
      add("surface", row.surface);
      break;
    case "search_click":
      add("surface", row.surface);
      add("rank", row.bucket);
      break;
    case "scroll_depth":
    case "read_time":
    case "tab_choice":
    case "kind_click":
    case "search_run":
    case "search_zero":
      add("bucket", row.bucket);
      if (row.surface.length > 0) add("surface", row.surface);
      break;
    case "page_edit":
    case "source_view":
      add("host", row.host);
      break;
    default:
      break;
  }
  return metrics;
}

/** The dedup identity of a counter row: everything but its count. The rollup and the storage
 *  delta-diff must agree on this exactly, so it lives here and both call it. */
export function counterKey(row: Omit<CounterRollupRow, "n">): string {
  return joinKeyParts(row.subjectType, row.subjectId, row.metric, row.bucket);
}

export function buildCounterRollup(
  observations: WaeCounterRow[],
  contexts: ReadonlyMap<string, DocoRollupContext>,
): CounterRollupRow[] {
  const totals = new Map<string, CounterRollupRow>();
  for (const observation of observations) {
    if (!isEvent(observation.event) || !Number.isFinite(observation.n) || observation.n <= 0) {
      continue;
    }
    const context = contexts.get(observation.docoId);
    const subjects: Omit<CounterRollupRow, "metric" | "bucket" | "n">[] = [
      { subjectType: "site", subjectId: "" },
    ];
    if (observation.docoId.length > 0) {
      subjects.push({ subjectType: "doco", subjectId: observation.docoId });
    }
    const projectId =
      observation.projectId.length > 0 ? observation.projectId : (context?.projectId ?? "");
    if (projectId.length > 0) subjects.push({ subjectType: "project", subjectId: projectId });
    if (context !== undefined && context.kindPath.length > 0) {
      subjects.push({ subjectType: "kind", subjectId: context.kindPath });
    }

    for (const subject of subjects) {
      const isKnownVersion = context?.versionIds.has(observation.versionId) ?? false;
      for (const metric of metricBuckets(observation, isKnownVersion)) {
        // A version belongs to one doco. Copying this breakdown to project,
        // kind, and site scope adds write volume without a useful public view.
        if (metric.metric.endsWith(".version") && subject.subjectType !== "doco") continue;
        const row = { ...subject, ...metric };
        const key = counterKey(row);
        const existing = totals.get(key);
        if (existing === undefined) totals.set(key, { ...row, n: observation.n });
        else existing.n += observation.n;
      }
    }
  }
  return [...totals.values()];
}
