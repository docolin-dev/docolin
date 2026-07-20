import { joinKeyParts } from "./key-separator";
import { publishesBreakdownBucket, publishesUniqueCount } from "./subject-stats";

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

export function filterCc0Counters(rows: Cc0CounterRow[]): Cc0CounterRow[] {
  const readTotals = new Map<string, number>();
  for (const row of rows) {
    if (row.metric === "read" && row.bucket.length === 0) {
      readTotals.set(subjectKey(row.subject_type, row.subject_id), Number(row.n));
    }
  }

  return rows.filter(
    (row) =>
      row.bucket.length === 0 ||
      publishesBreakdownBucket(
        Number(row.n),
        readTotals.get(subjectKey(row.subject_type, row.subject_id)) ?? 0,
      ),
  );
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
// read total of its own in the same subject shape.
export function filterCc0VersionUniques(
  rows: Cc0VersionUniqueRow[],
  counters: Cc0CounterRow[],
): Cc0VersionUniqueRow[] {
  return filterCc0SubjectUniques(rows, counters, "doco", (row) => row.doco_id);
}

// Site-wide uniques carry no subject id; the site read total is stored under the empty subject id.
export function filterCc0SiteUniques(
  rows: Cc0SiteUniqueRow[],
  counters: Cc0CounterRow[],
): Cc0SiteUniqueRow[] {
  return filterCc0SubjectUniques(rows, counters, "site", () => "");
}
