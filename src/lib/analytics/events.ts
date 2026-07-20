// The analytics event taxonomy, and the whitelist that enforces docolin's second privacy
// rule: NO STORED ROW MAY DESCRIBE A SINGLE READING SESSION.
//
// Scroll depth is not invasive because it is passive. It is invasive because it is normally
// stored joined to a session, a country and a timestamp, and that tuple is a fingerprint.
// So each event carries only the dimensions it strictly needs, and the pairings that would
// re-create a session are made *unrepresentable*: `scroll_depth` has no country slot,
// `page_request` has no country slot (a separate, doco-less `page_geo` event carries it),
// and `referrer` is its own event so a referrer host can never sit beside a read time.
//
// The whitelist is enforced twice: at compile time through `DimensionsFor`, so passing a
// forbidden dimension does not typecheck, and again at runtime in `buildEventDataPoint`,
// so a cast or a JSON payload cannot smuggle one through. Reviewing this one file is
// sufficient to audit the claim.
//
// Pure: no env, no crypto, no $lib imports, so the edge worker can import it directly.

import { isValidHllRegister } from "./hll";
import { ACTION_EVENTS } from "./reader-actions";

/** Cloudflare Analytics Engine dataset for everything that is counted. */
export const DATASET_EVENTS = "docolin_events";

/**
 * Separate dataset for unique-reader register observations. Split out because WAE allows
 * exactly one index per dataset, and these must be indexed on the HLL register (4096 values)
 * rather than the doco: at ~100 writes/sec per index value before sampling begins, indexing
 * on the register means sampling can never perturb a unique count.
 */
export const DATASET_UNIQUES = "docolin_uniques";

export const ANALYTICS_EVENTS = [
  // Server side, in the edge worker. Fires on every request, cache hit or miss.
  "page_request",
  "page_geo",
  "raw_fetch",
  "referrer",
  // Server side, in the MCP handlers. Never cached, therefore exact.
  "mcp_fetch",
  "mcp_impression",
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

/** The events that carry a per-version (`.version`) breakdown counter. */
export const VERSION_BREAKDOWN_EVENTS = [
  "page_request",
  "read",
  "mcp_fetch",
  ...ACTION_EVENTS,
] as const satisfies readonly AnalyticsEvent[];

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

/** The `.version` metric names read back for the per-version activity series. */
export const VERSION_BREAKDOWN_METRICS: readonly string[] = VERSION_BREAKDOWN_EVENTS.map(
  (event) => `${event}.version`,
);

/** The reader-action `.version` metric names, summed into the per-version actions series. */
export const ACTION_VERSION_METRICS: readonly string[] = ACTION_EVENTS.map(
  (event) => `${event}.version`,
);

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

// The WAE blob order (see BLOB_SLOTS): append only. Reordering silently remaps every stored
// series, since the rollup selects blob1..blob13 positionally.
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
  "locale",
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
 *     but carry no account, session, network, geography, or timing dimension. `page_edit` and
 *     `source_view` additionally carry the forge host they lead to, which describes the project
 *     rather than the reader. `scroll_depth`,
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
  page_geo: ["projectId", "country", "locale"],
  raw_fetch: ["docoId", "projectId", "uaClass", "botFamily"],
  referrer: ["docoId", "host"],

  mcp_fetch: ["docoId", "versionId"],
  mcp_impression: ["docoId", "tool"],
  mcp_tool_call: ["tool"],
  mcp_connect: ["clientFamily"],

  read: ["docoId", "versionId"],
  scroll_depth: ["docoId", "bucket"],
  read_time: ["docoId", "bucket"],
  code_copy: ["docoId", "versionId"],
  markdown_copy: ["docoId", "versionId"],
  raw_view: ["docoId", "versionId"],
  page_edit: ["docoId", "host", "versionId"],
  source_view: ["docoId", "host", "versionId"],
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
 * The dimensions a given event is permitted to carry, as a compile-time object type.
 * Passing one the event is not whitelisted for does not typecheck; omitting a whitelisted
 * one does not either, so a new dimension cannot be forgotten at an existing call site.
 */
export type DimensionsFor<E extends AnalyticsEvent> = Readonly<
  Record<(typeof EVENT_DIMENSIONS)[E][number], string>
>;

/** Slot 1 is the event name; the rest are DIMENSIONS in order. */
const BLOB_SLOTS: readonly Dimension[] = DIMENSIONS;

/** A datapoint in the shape Cloudflare Analytics Engine's `writeDataPoint` expects. */
export interface AnalyticsDataPoint {
  readonly dataset: string;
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
  for (const slot of BLOB_SLOTS) {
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

/** Scope of a unique-reader observation. Doco-scoped hashes cannot be correlated across docos. */
export type UniqueScope = "doco" | "doco_version" | "site" | "project";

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
  docoId: string,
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
    blobs: [scope, scope === "site" ? "" : docoId, scope === "doco_version" ? versionId : ""],
    doubles: [register.rank],
    indexes: [String(register.index)],
  };
}
