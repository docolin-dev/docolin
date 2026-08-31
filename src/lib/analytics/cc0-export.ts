import { joinKeyParts } from "./key-separator";
import {
  coversWholeMetric,
  meetsUniqueFloor,
  publishableBuckets,
  publishesBreakdownBucket,
  publishesUniqueCount,
  publishesVersionSplit,
} from "./subject-stats";

export interface Cc0CounterRow {
  subject_type: string;
  subject_id: string;
  day: string;
  metric: string;
  bucket: string;
  n: string;
}

export interface Cc0DocoUniqueRow {
  doco_id: string;
  day: string;
  sketch_version: number;
  cardinality: number;
}

export interface Cc0ProjectUniqueRow {
  project_id: string;
  day: string;
  sketch_version: number;
  cardinality: number;
}

export interface Cc0VersionUniqueRow {
  doco_id: string;
  version_id: string;
  day: string;
  sketch_version: number;
  cardinality: number;
}

export interface Cc0SiteUniqueRow {
  day: string;
  sketch_version: number;
  cardinality: number;
}

function subjectKey(subjectType: string, subjectId: string): string {
  return joinKeyParts(subjectType, subjectId);
}

/**
 * The subjects whose breakdowns may be published, keyed as `subject_type` + `subject_id`.
 *
 * Built from the day's unique-reader cardinalities, because a read total is forgeable from one
 * machine while a register costs an address prefix. It is not unforgeable: one ISP delegation
 * hands a subscriber hundreds, which is why published buckets are moved (see
 * `$lib/server/analytics/perturb`). A subject with no sketch at all, which is every `kind`, cannot
 * clear this and so publishes totals only.
 */
export function breakdownEligibleSubjects(
  doco: readonly Cc0DocoUniqueRow[],
  project: readonly Cc0ProjectUniqueRow[],
  site: readonly Cc0SiteUniqueRow[],
): Set<string> {
  const eligible = new Set<string>();
  for (const row of doco) {
    if (meetsUniqueFloor(row.cardinality)) eligible.add(subjectKey("doco", row.doco_id));
  }
  for (const row of project) {
    if (meetsUniqueFloor(row.cardinality)) eligible.add(subjectKey("project", row.project_id));
  }
  for (const row of site) {
    if (meetsUniqueFloor(row.cardinality)) eligible.add(subjectKey("site", ""));
  }
  return eligible;
}

/**
 * One row per primary key, summing any that share one.
 *
 * The read path renames every referrer host that has not earned a name to a single sentinel, so
 * several rows reach here sharing a bucket. The site sums them before it renders. The export must
 * too, and for a stronger reason: it names `analytics_counters` in every line, and that table's
 * primary key is exactly this tuple, so two lines sharing one is a unique violation for anyone
 * loading the file and a silently dropped count for anyone reading it into a dictionary.
 *
 * It also has to happen before the floor rather than after. The site floors the merged bucket; a
 * floor applied to the pieces withholds a bucket the site publishes, and the two then disagree
 * about the same day until somebody notices and reissues it.
 */
function mergedByKey(rows: readonly Cc0CounterRow[]): Cc0CounterRow[] {
  const merged = new Map<string, Cc0CounterRow>();
  for (const row of rows) {
    // The `analytics_counters` primary key. The day is part of it here, unlike `counterKey` in
    // ./counter-rollup.ts, which identifies a row within one day.
    const key = joinKeyParts(row.subject_type, row.subject_id, row.day, row.metric, row.bucket);
    const existing = merged.get(key);
    // BigInt, not Number: `n` is a bigint column carried as text precisely so a count past 2^53
    // survives the round trip, and summing through Number would undo that.
    merged.set(
      key,
      existing === undefined ? row : { ...existing, n: String(BigInt(existing.n) + BigInt(row.n)) },
    );
  }
  return [...merged.values()];
}

export function filterCc0Counters(
  rows: Cc0CounterRow[],
  breakdownEligible: ReadonlySet<string>,
): Cc0CounterRow[] {
  const deduped = mergedByKey(rows);

  // Bucketed rows grouped by subject and metric, because whether one bucket may be published
  // depends on whether its siblings could: for a fixed ladder, a band missing from a set published
  // beside its parent event's total states that band's count by subtraction and its name from the
  // list in this repository. Row by row is not enough here. Bucketless rows are each metric's own
  // total, which is what `coversWholeMetric` asks its buckets to add up to.
  const byMetric = new Map<string, Cc0CounterRow[]>();
  const metricTotals = new Map<string, bigint>();
  for (const row of deduped) {
    const key = joinKeyParts(row.subject_type, row.subject_id, row.metric);
    if (row.bucket.length === 0) metricTotals.set(key, BigInt(row.n));
    else byMetric.set(key, [...(byMetric.get(key) ?? []), row]);
  }

  const publishable = new Set<Cc0CounterRow>();
  for (const buckets of byMetric.values()) {
    const subject = subjectKey(buckets[0].subject_type, buckets[0].subject_id);
    // Both gates, exactly as the read path applies them: the subject cleared the reader floor,
    // and the row cleared it on its own. Gating on reads alone would let 25 looped requests from
    // one machine publish a quiet subject's whole breakdown set.
    if (!breakdownEligible.has(subject)) continue;
    const reads = Number(
      metricTotals.get(joinKeyParts(buckets[0].subject_type, buckets[0].subject_id, "read")) ?? 0n,
    );
    const metric = buckets[0].metric;
    const kept = publishableBuckets(metric, buckets, (bucket) =>
      publishesBreakdownBucket(Number(bucket.n), reads),
    );
    // `publishableBuckets` refuses a ladder with a bucket the floor withheld, but a version that
    // went UNWRITTEN leaves the same gap while looking complete from the buckets alone; see
    // `coversWholeMetric` for why that is the only breakdown asked to add up.
    if (coversWholeMetric(metric)) {
      const parent = metricTotals.get(
        joinKeyParts(
          buckets[0].subject_type,
          buckets[0].subject_id,
          metric.slice(0, metric.lastIndexOf(".")),
        ),
      );
      const accounted = kept.reduce((sum, row) => sum + BigInt(row.n), 0n);
      if (parent !== undefined && accounted !== parent) continue;
    }
    for (const row of kept) publishable.add(row);
  }

  return deduped.filter((row) => row.bucket.length === 0 || publishable.has(row));
}

// The caller passes exactly one day's counter rows: reads are keyed by subject alone, so rows
// from a second day would overwrite rather than accumulate.
function filterCc0SubjectUniques<T extends { sketch_version: number; cardinality: number }>(
  rows: T[],
  counters: Cc0CounterRow[],
  subjectType: string,
  subjectIdOf: (row: T) => string,
): T[] {
  const reads = new Map<string, bigint>();
  for (const row of counters) {
    if (row.subject_type === subjectType && row.metric === "read" && row.bucket.length === 0) {
      reads.set(row.subject_id, BigInt(row.n));
    }
  }

  return rows.filter((row) =>
    publishesUniqueCount(row.cardinality, Number(reads.get(subjectIdOf(row)) ?? 0n)),
  );
}

export function filterCc0DocoUniques(
  rows: Cc0DocoUniqueRow[],
  counters: Cc0CounterRow[],
): Cc0DocoUniqueRow[] {
  return filterCc0SubjectUniques(rows, counters, "doco", (row) => row.doco_id);
}

export function filterCc0ProjectUniques(
  rows: Cc0ProjectUniqueRow[],
  counters: Cc0CounterRow[],
): Cc0ProjectUniqueRow[] {
  return filterCc0SubjectUniques(rows, counters, "project", (row) => row.project_id);
}

// A per-version cardinality is gated on its parent doco's read activity, since a version has no
// read total of its own in the same subject shape. Then, unlike every other scope here, one doco
// contributes several rows for one day, which makes the day a ladder rather than a single figure.
export function filterCc0VersionUniques(
  rows: Cc0VersionUniqueRow[],
  counters: Cc0CounterRow[],
): Cc0VersionUniqueRow[] {
  const eligible = new Set(filterCc0SubjectUniques(rows, counters, "doco", (row) => row.doco_id));

  const byDocoDay = new Map<string, Cc0VersionUniqueRow[]>();
  for (const row of rows) {
    const key = joinKeyParts(row.doco_id, row.day, String(row.sketch_version));
    byDocoDay.set(key, [...(byDocoDay.get(key) ?? []), row]);
  }
  return [...byDocoDay.values()].flatMap((split) =>
    // Measured over every version of that day, not over the survivors, because what a partial
    // split gives away is which versions are missing from it.
    publishesVersionSplit(split.map((row) => (eligible.has(row) ? row.cardinality : 0)))
      ? split
      : [],
  );
}

// Site-wide uniques carry no subject id; the site read total is stored under the empty subject id.
export function filterCc0SiteUniques(
  rows: Cc0SiteUniqueRow[],
  counters: Cc0CounterRow[],
): Cc0SiteUniqueRow[] {
  return filterCc0SubjectUniques(rows, counters, "site", () => "");
}
