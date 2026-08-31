import {
  ANALYTICS_EVENTS,
  BREAKDOWN_DIMENSIONS,
  VERSION_BREAKDOWN_EVENTS,
  VERSION_DIMENSION,
  type AnalyticsEvent,
  type Dimension,
} from "./events";
import { joinKeyParts } from "./key-separator";
import { isVersionMetric } from "./subject-stats";
// Type-only, so nothing from the schema module is bundled: the column's domain is declared where
// the column is, and a subject type added there cannot be missed here.
import type { StatsSubjectType } from "$lib/server/db/schema/analytics";

const VERSION_BREAKDOWN_EVENT_SET = new Set<string>(VERSION_BREAKDOWN_EVENTS);

/**
 * One grouped row as Analytics Engine returns it.
 *
 * Derived from `DIMENSIONS` rather than listed again, so a dimension added there cannot be left
 * out here. The blob slots are positional, and a dimension the read path does not select is
 * written, billed, and never reaches Neon, with nothing failing until someone notices the column
 * is empty and the source has aged out.
 */
export type WaeCounterRow = Record<Dimension, string> & {
  event: string;
  n: number;
};

export interface DocoRollupContext {
  projectId: string;
  kindPath: string;
  versionIds: ReadonlySet<string>;
}

export interface CounterRollupRow {
  subjectType: StatsSubjectType;
  subjectId: string;
  metric: string;
  bucket: string;
  n: number;
}

function isEvent(value: string): value is AnalyticsEvent {
  return (ANALYTICS_EVENTS as readonly string[]).includes(value);
}

/**
 * The metrics one observation contributes: the event's own total, plus one `.dimension` breakdown
 * for each entry `BREAKDOWN_DIMENSIONS` gives the event.
 *
 * Driven off that table, so the name and the field that fills it are paired in exactly one place.
 */
function metricBuckets(
  row: WaeCounterRow,
  event: AnalyticsEvent,
  isKnownVersion: boolean,
): { metric: string; bucket: string }[] {
  const metrics: { metric: string; bucket: string }[] = [{ metric: event, bucket: "" }];
  const add = (dimension: string, bucket: string): void => {
    if (bucket.length > 0) metrics.push({ metric: `${event}.${dimension}`, bucket });
  };

  if (isKnownVersion && VERSION_BREAKDOWN_EVENT_SET.has(event)) {
    add(VERSION_DIMENSION, row.versionId);
  }

  for (const [dimension, source] of Object.entries(BREAKDOWN_DIMENSIONS[event])) {
    add(dimension, row[source]);
  }
  return metrics;
}

/**
 * The all-time change a day's replacement makes: what the day will hold, minus what it held.
 *
 * A wrong sign here is unrecoverable rather than merely wrong. `stats_total` is the all-time
 * figure and nothing ever recomputes it from scratch; it is only ever moved by these deltas, so a
 * reversed subtraction drifts it further from the truth on every re-roll of every day.
 */
export function counterDeltas(
  previous: readonly CounterRollupRow[],
  next: readonly CounterRollupRow[],
): CounterRollupRow[] {
  const oldByKey = new Map(previous.map((row) => [counterKey(row), row]));
  const nextByKey = new Map(next.map((row) => [counterKey(row), row]));
  const changes: CounterRollupRow[] = [];
  for (const [rowKey, row] of new Map([...oldByKey, ...nextByKey])) {
    const delta = (nextByKey.get(rowKey)?.n ?? 0) - (oldByKey.get(rowKey)?.n ?? 0);
    if (delta !== 0) changes.push({ ...row, n: delta });
  }
  return changes;
}

/**
 * Whether a day that already has stored rows must refuse an empty upstream read.
 *
 * Analytics Engine keeps a completed day for its whole retention window, so nothing upstream can
 * empty a day that is already on file: an empty read against stored rows is the query failing.
 * Replacing anyway deletes the day AND subtracts it from the all-time totals, and because the
 * cursor advances past it, nothing ever revisits it. This is the most destructive thing the
 * rollup can do, so it is a named rule with a test rather than a condition in a transaction.
 */
export function refusesEmptyReplacement(observed: number, hasStored: boolean): boolean {
  return observed === 0 && hasStored;
}

/** The dedup identity of a counter row: everything but its count. The rollup and the storage
 *  delta-diff must agree on this exactly, so it lives here and both call it. */
export function counterKey(row: Omit<CounterRollupRow, "n">): string {
  return joinKeyParts(row.subjectType, row.subjectId, row.metric, row.bucket);
}

export function buildCounterRollup(
  observations: WaeCounterRow[],
  contexts: ReadonlyMap<string, DocoRollupContext>,
  /** The project ids that exist. An observation naming any other is not published. */
  knownProjectIds: ReadonlySet<string>,
): CounterRollupRow[] {
  const totals = new Map<string, CounterRollupRow>();
  for (const observation of observations) {
    // Integer, not merely finite: `n` is inserted into a bigint column, and Postgres rejects
    // "1.5" mid-statement. That aborts the day's transaction, and since the cursor only advances
    // on success the same day is retried and fails identically until it ages out of WAE.
    const event = observation.event;
    if (!isEvent(event) || !Number.isInteger(observation.n) || observation.n <= 0) {
      continue;
    }
    const context = contexts.get(observation.docoId);
    // A subject is published only once the database says it exists. Ids arrive from a beacon body
    // where a uuid check proves shape and nothing else, so an unnamed doco would otherwise create
    // its own subject rows, and its claimed project would collect the traffic. Dropping the whole
    // observation, site row included, is deliberate: a forged id must not reach any total.
    if (observation.docoId.length > 0 && context === undefined) continue;
    const subjects: Omit<CounterRollupRow, "metric" | "bucket" | "n">[] = [
      { subjectType: "site", subjectId: "" },
    ];
    if (observation.docoId.length > 0) {
      subjects.push({ subjectType: "doco", subjectId: observation.docoId });
    }
    // A project from the doco's context is database-derived and trusted. One the observation
    // supplies is not: `page_geo` carries a project and no doco, so it has no context to check
    // against and must be matched against the real projects instead.
    const projectId = context?.projectId ?? observation.projectId;
    const isRealProject = context !== undefined || knownProjectIds.has(projectId);
    if (projectId.length > 0 && isRealProject) {
      subjects.push({ subjectType: "project", subjectId: projectId });
    }
    // No surface reads the kind subject: it exists for the CC0 export, which dumps the counters
    // wholesale. Kept because WAE holds its data for a bounded window (see WAE_RETENTION_DAYS), so
    // a kind figure not written now cannot be recovered later. Its share of write volume falls as
    // the taxonomy fills: measured at 42% with one doco per kind, 4.9% at fifteen.
    if (context !== undefined && context.kindPath.length > 0) {
      subjects.push({ subjectType: "kind", subjectId: context.kindPath });
    }

    for (const subject of subjects) {
      const isKnownVersion = context?.versionIds.has(observation.versionId) ?? false;
      for (const metric of metricBuckets(observation, event, isKnownVersion)) {
        // A version belongs to one doco. Copying this breakdown to project,
        // kind, and site scope adds write volume without a useful public view.
        if (isVersionMetric(metric.metric) && subject.subjectType !== "doco") {
          continue;
        }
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
