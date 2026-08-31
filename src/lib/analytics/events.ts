// The analytics event taxonomy, and the whitelist that enforces docolin's second privacy
// rule: NO STORED ROW MAY HOLD THE DIMENSIONS THAT WOULD RECONSTRUCT A READING SESSION.
//
// Scroll depth is not invasive because it is passive. It is invasive because it is normally
// stored joined to a session, a country and a timestamp, and that tuple is a fingerprint.
// So each event carries only the dimensions it strictly needs, and the pairings that would
// re-create a session are made *unrepresentable*: `scroll_depth` has no country slot,
// `page_request` has no country slot (a separate, doco-less `page_geo` event carries it),
// and `referrer` is its own event so a referrer host can never sit beside a read time.
//
// The guarantee is per row: on a quiet day several n=1 rows still describe one visit, and plain
// daily totals are served unfloored, so the k floor does not cover this.
//
// The whitelist is enforced twice: at compile time through `DimensionsFor`, so passing a
// forbidden dimension does not typecheck, and again at runtime in `buildEventDataPoint`,
// so a cast or a JSON payload cannot smuggle one through.

import { isValidHllRegister } from "./hll";
import { ACTION_EVENTS } from "./reader-actions";
// Type-only, and it must stay so: `subject-stats` reaches the stats page, and a runtime cycle
// through it would pull this module into a bundle a content blocker refuses.
import type { PublicStatsMetric } from "./subject-stats";

/** Cloudflare Analytics Engine dataset for everything that is counted. */
export const DATASET_EVENTS = "docolin_events";

/**
 * Separate dataset for unique-reader register observations. Split out because WAE allows exactly
 * one index per dataset, and these must be indexed on the HLL register rather than the doco:
 * spreading writes over 4096 index values keeps each one far below the rate at which WAE starts
 * sampling, where a hot doco's own index value would not be.
 *
 * It reduces the exposure rather than removing it. The rollup reads these with `MAX(rank)`, and
 * a maximum cannot be corrected by `_sample_interval` the way the counters' `SUM` is, so sampling
 * here would silently lower a unique count with no trace in the data. All four scopes share the
 * index, so the rate per value is their sum. `readUniqueDay` reports the sample interval it saw
 * so the condition is visible rather than invisible.
 */
export const DATASET_UNIQUES = "docolin_uniques";

export const ANALYTICS_EVENTS = [
  // Server side, from the response. The Worker sits in front of the edge cache, so a cache hit
  // still counts; a browser revalidating its own copy answers 304 and does not, since it never
  // asked for the page. The edge Worker writes these, and the app writes the first two as well
  // when it serves the navigation endpoint itself.
  "page_request",
  "page_geo",
  "raw_fetch",
  "referrer",
  // Server side, in the MCP handlers. Never cached, therefore exact.
  "mcp_fetch",
  "mcp_tool_call",
  "mcp_connect",
  // Client beacon.
  "read",
  "scroll_depth",
  "read_time",
  "code_copy",
  "markdown_copy",
  "raw_view",
  "page_edit",
  "source_view",
  "discussion_open",
  "chart_copy",
  "page_next",
  "page_prev",
  "tab_choice",
  "kind_click",
  "search_run",
  "search_impression",
  "search_click",
  "search_zero",
] as const;

export type AnalyticsEvent = (typeof ANALYTICS_EVENTS)[number];

/**
 * Which events feed each tile on the stats pages.
 *
 * One table, because three separate things read this fact: the rollup decides from it which events
 * get a `.version` counter, the daily series folds events into tile totals with it, and the
 * per-version series selects its metrics with it. Stated three times, adding a tile means editing
 * three files and missing one is silent in both directions: miss the rollup and the per-version
 * chart is empty, miss the series and the tile's daily line reads zero beside an all-time total
 * that does not.
 *
 * `uniqueReaders` is absent because it is not counted from events at all: it comes from the HLL
 * sketches, which is why it is the one tile with no event list to get wrong.
 */
export const STATS_METRIC_EVENTS = {
  reads: ["read"],
  pageRequests: ["page_request"],
  aiFetches: ["mcp_fetch"],
  actions: ACTION_EVENTS,
} as const satisfies Record<Exclude<PublicStatsMetric, "uniqueReaders">, readonly AnalyticsEvent[]>;

/** The events that carry a per-version (`.version`) breakdown counter. */
export const VERSION_BREAKDOWN_EVENTS: readonly AnalyticsEvent[] =
  Object.values(STATS_METRIC_EVENTS).flat();

/**
 * The events whose bucket is a kind path. Their value arrives from outside (a `?kind=` in the
 * URL, an argument an AI passes), so the rollup checks it against the real taxonomy before it
 * can become public data.
 */
export const KIND_BUCKET_EVENTS = [
  "search_run",
  "search_zero",
  "kind_click",
] as const satisfies readonly AnalyticsEvent[];

/** The dimension a per-version breakdown splits on. */
export const VERSION_DIMENSION = "version";

/**
 * The metric name a per-version breakdown is stored under.
 *
 * The rollup writes these names and three read paths match them, so a renamed event that reached
 * only some of them would leave the rollup writing rows nothing reads: the per-version chart goes
 * empty and nothing fails. Taking an `AnalyticsEvent` rather than a string makes that rename a
 * compile error at every site instead.
 */
export function versionMetric(event: AnalyticsEvent): string {
  return `${event}.${VERSION_DIMENSION}`;
}

/** The `.version` metric names read back for the per-version activity series. */
export const VERSION_BREAKDOWN_METRICS: readonly string[] =
  VERSION_BREAKDOWN_EVENTS.map(versionMetric);

/**
 * The events a browser beacon may report: the client subset of ANALYTICS_EVENTS. Server-only
 * events (page_request, page_geo, raw_fetch, referrer, and the mcp_* family) are produced on the
 * server and are never accepted from a beacon body.
 */
export const CLIENT_BEACON_EVENTS = [
  "read",
  "scroll_depth",
  "read_time",
  ...ACTION_EVENTS,
  "tab_choice",
  "kind_click",
  "search_run",
  "search_impression",
  "search_click",
  "search_zero",
] as const satisfies readonly AnalyticsEvent[];

// The WAE blob order, and the slot each dimension occupies. Append only once deployed:
// reordering silently remaps every stored series, since the rollup selects blob1..blobN
// positionally and has no way to notice the shift.
export const DIMENSIONS = [
  "docoId",
  "projectId",
  "surface",
  "uaClass",
  "botFamily",
  "tool",
  "clientFamily",
  "host",
  "bucket",
  "country",
  "versionId",
] as const;

export type Dimension = (typeof DIMENSIONS)[number];

/**
 * Which dimensions each event may carry. Adding a dimension here is a privacy decision,
 * not a plumbing decision.
 *
 * Note what is absent, deliberately:
 *   - `page_request` has no `country`. Country per doco is forbidden at any k, so the
 *     doco id and the country never share a row; `page_geo` carries country with the
 *     project only. That guarantee covers the durable Neon store, not Analytics Engine, whose
 *     rows keep timestamps: a holder of the WAE token could match the two events by near-equal
 *     time until they age out of its window.
 *   - `read` and the reader-action events (`ACTION_EVENTS`) may identify the served version,
 *     but carry no account, session, network, geography, or timing dimension. `scroll_depth`,
 *     `read_time`, `tab_choice`, and `kind_click` add only a coarse bucket and deliberately omit
 *     the version. None of these rows can be assembled into an engagement profile.
 *   - `mcp_fetch` has no authenticated-vs-anonymous flag even though the boolean is
 *     available at the call site. No read is ever attributed to an account.
 *   - the search events carry no query text, ever. `search_run` and `search_zero` count a
 *     search and its kind filter without naming a doco, so what one reader looked for is not
 *     recoverable; `search_impression` and `search_click` name a doco without naming the
 *     search. Nothing links a search to the fetch that may follow it, which is why an AI
 *     click-through rate does not exist: measuring it would mean recording a session.
 *   - no event carries a session id, a user id, a referrer path, or a user-agent string.
 */
export const EVENT_DIMENSIONS = {
  page_request: ["docoId", "projectId", "uaClass", "botFamily", "versionId"],
  page_geo: ["projectId", "country"],
  raw_fetch: ["docoId", "projectId", "uaClass", "botFamily"],
  referrer: ["docoId", "host"],

  mcp_fetch: ["docoId", "versionId"],
  mcp_tool_call: ["tool"],
  mcp_connect: ["clientFamily"],

  read: ["docoId", "versionId"],
  scroll_depth: ["docoId", "bucket"],
  read_time: ["docoId", "bucket"],
  code_copy: ["docoId", "versionId"],
  markdown_copy: ["docoId", "versionId"],
  raw_view: ["docoId", "versionId"],
  page_edit: ["docoId", "versionId"],
  source_view: ["docoId", "versionId"],
  discussion_open: ["docoId", "versionId"],
  chart_copy: ["docoId", "versionId"],
  page_next: ["docoId", "versionId"],
  page_prev: ["docoId", "versionId"],
  tab_choice: ["docoId", "bucket"],
  kind_click: ["docoId", "bucket"],

  search_run: ["surface", "bucket"],
  search_impression: ["surface", "docoId"],
  search_click: ["surface", "docoId", "bucket"],
  search_zero: ["surface", "bucket"],
} as const satisfies Record<AnalyticsEvent, readonly Dimension[]>;

/**
 * The `.dimension` breakdowns each event publishes, and which stored dimension fills each one.
 *
 * The public suffix is the key and the WAE dimension is the value, because the two differ often
 * enough that pairing them by eye is where this went wrong: `mcp_connect.client` is filled by
 * `clientFamily`, and `search_click.rank` by `bucket`. Written once here, so the rollup cannot
 * pair a name with the wrong field and no reader can ask for a name the rollup never writes.
 *
 * `satisfies Record<AnalyticsEvent, ...>` is what makes it exhaustive: an event added to the
 * taxonomy and not given an entry stops compiling, rather than quietly producing a total with no
 * breakdowns while its dimensions are written to Analytics Engine and billed for. The value type
 * ties each suffix to a dimension the event is actually whitelisted to carry in `EVENT_DIMENSIONS`,
 * so a breakdown can never name a slot that is always empty for that event.
 *
 * `.version` is not here: it is conditional on the version being known, and `versionMetric` and
 * `VERSION_BREAKDOWN_EVENTS` already carry it.
 */
export const BREAKDOWN_DIMENSIONS = {
  page_request: { ua_class: "uaClass", bot_family: "botFamily" },
  page_geo: { country: "country" },
  raw_fetch: { ua_class: "uaClass", bot_family: "botFamily" },
  referrer: { host: "host" },

  mcp_fetch: {},
  mcp_tool_call: { tool: "tool" },
  mcp_connect: { client: "clientFamily" },

  read: {},
  scroll_depth: { bucket: "bucket" },
  read_time: { bucket: "bucket" },
  code_copy: {},
  markdown_copy: {},
  raw_view: {},
  page_edit: {},
  source_view: {},
  discussion_open: {},
  chart_copy: {},
  page_next: {},
  page_prev: {},
  tab_choice: { bucket: "bucket" },
  kind_click: { bucket: "bucket" },

  search_run: { bucket: "bucket", surface: "surface" },
  search_impression: { surface: "surface" },
  search_click: { rank: "bucket", surface: "surface" },
  search_zero: { bucket: "bucket", surface: "surface" },
} as const satisfies {
  [E in AnalyticsEvent]: Readonly<Record<string, (typeof EVENT_DIMENSIONS)[E][number]>>;
};

/**
 * One breakdown's metric name as a type, so the surfaces that spell it as a literal are held to the
 * table above.
 *
 * A type and not a function, because the stats page must not import this module at runtime: a
 * content blocker refuses any request whose path contains "events" and takes the component down.
 * A type-only import is erased at build.
 *
 * The dimension is a parameter rather than a union over the event's dimensions, so the type has
 * exactly one inhabitant. Left as a union, an event carrying two breakdowns would accept either of
 * them, and a constant named for one could quietly hold the other: `search_click.surface` under a
 * rank label renders real numbers beside a heading that misdescribes them.
 */
export type BreakdownMetric<
  E extends AnalyticsEvent,
  D extends keyof (typeof BREAKDOWN_DIMENSIONS)[E] & string,
> = `${E}.${D}`;

/**
 * The dimensions a given event is permitted to carry, as a compile-time object type.
 * Passing one the event is not whitelisted for does not typecheck; omitting a whitelisted
 * one does not either, so a new dimension cannot be forgotten at an existing call site.
 */
export type DimensionsFor<E extends AnalyticsEvent> = Readonly<
  Record<(typeof EVENT_DIMENSIONS)[E][number], string>
>;

/** A datapoint in the shape Cloudflare Analytics Engine's `writeDataPoint` expects. */
export interface AnalyticsDataPoint {
  readonly dataset: string;
  /** Positional, and read back by position; see DIMENSIONS above for the slot order. */
  readonly blobs: string[];
  readonly doubles: number[];
  readonly indexes: string[];
}

/** The subset of Cloudflare's dataset binding this code needs, so callers can pass either the
 *  Worker binding or the platform one without importing the Cloudflare types. */
export interface AnalyticsSink {
  writeDataPoint: (point: { blobs: string[]; doubles: number[]; indexes: string[] }) => void;
}

/**
 * Writes a datapoint and swallows any failure.
 *
 * Analytics Engine is an external best-effort sink on paths that must not fail because of it: a
 * public unauthenticated beacon, a cached page response, an MCP tool result. A dropped datapoint
 * costs a count; a thrown one would cost the reader their page.
 */
export function writeDataPointSafely(
  sink: AnalyticsSink | undefined,
  point: AnalyticsDataPoint,
): void {
  if (sink === undefined) return;
  try {
    sink.writeDataPoint({ blobs: point.blobs, doubles: point.doubles, indexes: point.indexes });
  } catch {
    // See above: dropping the datapoint is the intended outcome.
  }
}

/** WAE truncates an index above 96 bytes, which would silently merge distinct series. */
const MAX_INDEX_BYTES = 96;

function clampIndex(value: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(value).length <= MAX_INDEX_BYTES) return value;
  // Slicing UTF-8 can split a trailing multibyte codepoint, which TextDecoder replaces with
  // a 3-byte U+FFFD, so the re-encoded string can end up LONGER than the cut. Shrink until
  // it genuinely fits, otherwise WAE truncates again and silently merges distinct series.
  let end = MAX_INDEX_BYTES;
  let clamped = new TextDecoder().decode(encoder.encode(value).slice(0, end));
  while (encoder.encode(clamped).length > MAX_INDEX_BYTES && end > 0) {
    end -= 1;
    clamped = new TextDecoder().decode(encoder.encode(value).slice(0, end));
  }
  return clamped;
}

/**
 * Builds a counted datapoint. Any dimension not whitelisted for `event` is dropped rather
 * than written, so neither a type cast nor an attacker-supplied beacon body can widen the
 * row. The doco id is the index, so a hot doco samples (and `SUM(_sample_interval)` corrects
 * it) while a quiet one never does.
 */
export function buildEventDataPoint<E extends AnalyticsEvent>(
  event: E,
  dimensions: DimensionsFor<E>,
): AnalyticsDataPoint {
  const allowed = new Set<string>(EVENT_DIMENSIONS[event]);
  const provided: Readonly<Partial<Record<Dimension, string>>> = dimensions;

  const blobs = [event as string];
  for (const slot of DIMENSIONS) {
    const value = allowed.has(slot) ? provided[slot] : undefined;
    blobs.push(value ?? "");
  }

  // Index on the doco when the event has one, so per-doco series stay separable and a hot doco
  // samples without dragging the quiet ones with it. Everything else shares one index value per
  // event name, which is the only key those events have; `SUM(_sample_interval)` corrects the
  // totals if that value ever samples.
  const docoId = allowed.has("docoId") ? provided.docoId : undefined;
  const index = docoId !== undefined && docoId.length > 0 ? docoId : (event as string);

  return { dataset: DATASET_EVENTS, blobs, doubles: [1], indexes: [clampIndex(index)] };
}

/**
 * The datapoints one page read reports: the request, and its country when the caller's edge knows
 * it. A page that names no doco still counts as a request, so `meta` is optional.
 *
 * Shared because a page read reaches this three ways: proxied through the edge Worker, announced
 * by the client beacon on a same-page navigation, and through the app's own fallback endpoint. A
 * dimension added to one and not the others would make the same read count differently depending
 * on which of them saw it.
 */
export function navigationDataPoints(
  meta: { docoId: string; versionId: string; projectId: string } | null,
  ua: { uaClass: string; botFamily: string },
  country: string,
): AnalyticsDataPoint[] {
  const points = [
    buildEventDataPoint("page_request", {
      docoId: meta?.docoId ?? "",
      projectId: meta?.projectId ?? "",
      uaClass: ua.uaClass,
      botFamily: ua.botFamily,
      versionId: meta?.versionId ?? "",
    }),
  ];
  // No country for a page that names no doco. A `page_geo` row is scoped to a project and says a
  // doco of it was read from somewhere; the site's own pages belong to no project, so the row
  // would have to carry an empty one and would then describe nothing but a visit.
  if (meta !== null && country.length > 0) {
    points.push(buildEventDataPoint("page_geo", { projectId: meta.projectId, country }));
  }
  return points;
}

/**
 * Scope of a unique-reader observation, as written into the WAE blob and read back by the rollup.
 *
 * NOT the HMAC domain tag, which is `VisitorScope` in ./visitor.ts and spells the version scope
 * with a hyphen. The two are one character apart and merging them repartitions every stored
 * register, so ./visitor.ts states that at length; this is the other half of the pair.
 */
export const UNIQUE_SCOPES = ["doco", "doco_version", "site", "project"] as const;
export type UniqueScope = (typeof UNIQUE_SCOPES)[number];

/** Whether a scope string a deployed Worker wrote is one this build knows how to store. */
export function isUniqueScope(value: string): value is UniqueScope {
  return (UNIQUE_SCOPES as readonly string[]).includes(value);
}

/**
 * Builds a unique-reader register observation.
 *
 * The rank rides in a double so the rollup can take `max()` over it. What the register means,
 * and why it is not a visitor identifier, is in visitor.ts where it is derived.
 *
 * The site-scoped variant deliberately carries no doco id, so no stored row reveals what a
 * given network read.
 */
export function buildUniqueDataPoint(
  scope: UniqueScope,
  /** The subject the register belongs to: a doco for doco scope, a project for project scope. */
  subjectId: string,
  register: { readonly index: number; readonly rank: number },
  versionId = "",
): AnalyticsDataPoint {
  // The register always comes from hllRegisterOf, which guarantees these ranges, but this is
  // the boundary where a bad value would enter WAE and silently corrupt a sketch the rollup
  // rebuilds. Fail loudly here instead.
  if (!isValidHllRegister(register.index, register.rank)) {
    throw new Error(
      `hll register out of range: index=${String(register.index)} rank=${String(register.rank)}`,
    );
  }
  if (scope === "doco_version" && versionId.length === 0) {
    throw new Error("version-scoped unique observation requires a version id");
  }
  return {
    dataset: DATASET_UNIQUES,
    blobs: [scope, scope === "site" ? "" : subjectId, scope === "doco_version" ? versionId : ""],
    doubles: [register.rank],
    indexes: [String(register.index)],
  };
}
