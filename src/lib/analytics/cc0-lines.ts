import {
  breakdownEligibleSubjects,
  filterCc0Counters,
  filterCc0DocoUniques,
  filterCc0ProjectUniques,
  filterCc0SiteUniques,
  filterCc0VersionUniques,
  type Cc0CounterRow,
  type Cc0DocoUniqueRow,
  type Cc0ProjectUniqueRow,
  type Cc0SiteUniqueRow,
  type Cc0VersionUniqueRow,
} from "./cc0-export";
import { BREAKDOWN_K, PERTURB_BOUND } from "./subject-stats";

export interface Cc0Line {
  table: string;
  row: unknown;
}

export const CC0_MANIFEST = "manifest";
export const CC0_COUNTERS = "analytics_counters";
export const CC0_DOCO_UNIQUES = "doco_uniques_daily";
export const CC0_VERSION_UNIQUES = "doco_version_uniques_daily";
export const CC0_PROJECT_UNIQUES = "project_uniques_daily";
export const CC0_SITE_UNIQUES = "site_uniques_daily";
export const CC0_PANGO_HISTORY = "pango_history";

/** Everything a day's export is built from, before the publication rules are applied. */
export interface Cc0Rows {
  counters: Cc0CounterRow[];
  docoUniques: Cc0DocoUniqueRow[];
  versionUniques: Cc0VersionUniqueRow[];
  projectUniques: Cc0ProjectUniqueRow[];
  siteUniques: Cc0SiteUniqueRow[];
  pango: unknown[];
}

declare const publishedBrand: unique symbol;

/**
 * Counter rows that have been through the offsets, which is the last thing that happens to them.
 *
 * A brand rather than a comment, because forgetting the step is invisible: dropping the assignment
 * at the export's one call site published exact counts forever with every test and `bun run check`
 * green. Nothing can produce this type except `perturbedCounterRows` and the reissue path, and
 * `cc0LinesFrom` accepts nothing else, so the omission is now a compile error instead of a silent
 * privacy regression.
 */
export type PublishedCounters = Cc0CounterRow[] & { readonly [publishedBrand]: true };

/** A day's rows with the counters already moved, which is the only shape that may be written. */
export interface PublishedCc0Rows extends Omit<Cc0Rows, "counters"> {
  counters: PublishedCounters;
}

export function serializeCc0(lines: readonly Cc0Line[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

/**
 * Parses an export back into its lines.
 *
 * Throws on a line that is not an object carrying a string `table` and a `row`, because the only
 * caller republishes what it parsed: a line it cannot understand is a line it would silently drop.
 */
export function parseCc0(ndjson: string): Cc0Line[] {
  return ndjson
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line, index) => {
      const parsed: unknown = JSON.parse(line);
      const { table, row } = (parsed ?? {}) as { table?: unknown; row?: unknown };
      if (typeof table !== "string" || typeof row !== "object" || row === null) {
        throw new Error(`cc0 line ${String(index)} is not a {table, row} pair`);
      }
      return { table, row };
    });
}

/**
 * The publication rules, applied once, by both the path that first publishes a day and the path
 * that withdraws from it.
 *
 * One definition because the two paths deciding a day differently is the exact failure a reissue
 * exists to prevent, and nothing would report it: the day would simply mean something else after
 * a withdrawal than it did before.
 */
export function applyCc0Rules(rows: Cc0Rows): Cc0Rows {
  // Every filter reads the counters as they arrive, never as they leave, so the order these run in
  // cannot change the answer.
  const { counters } = rows;
  return {
    counters: filterCc0Counters(
      counters,
      breakdownEligibleSubjects(rows.docoUniques, rows.projectUniques, rows.siteUniques),
    ),
    docoUniques: filterCc0DocoUniques(rows.docoUniques, counters),
    versionUniques: filterCc0VersionUniques(rows.versionUniques, counters),
    projectUniques: filterCc0ProjectUniques(rows.projectUniques, counters),
    siteUniques: filterCc0SiteUniques(rows.siteUniques, counters),
    pango: rows.pango,
  };
}

/** The day's lines, manifest first, in the order every consumer has seen since the first export. */
export function cc0LinesFrom(manifest: unknown, rows: PublishedCc0Rows): Cc0Line[] {
  return [
    { table: CC0_MANIFEST, row: manifest },
    ...rows.counters.map((row) => ({ table: CC0_COUNTERS, row })),
    ...rows.docoUniques.map((row) => ({ table: CC0_DOCO_UNIQUES, row })),
    ...rows.versionUniques.map((row) => ({ table: CC0_VERSION_UNIQUES, row })),
    ...rows.projectUniques.map((row) => ({ table: CC0_PROJECT_UNIQUES, row })),
    ...rows.siteUniques.map((row) => ({ table: CC0_SITE_UNIQUES, row })),
    ...rows.pango.map((row) => ({ table: CC0_PANGO_HISTORY, row })),
  ];
}

const rowsOf = <T>(lines: readonly Cc0Line[], table: string): T[] =>
  lines.filter((line) => line.table === table).map((line) => line.row as T);

const CC0_TABLES = new Set<string>([
  CC0_MANIFEST,
  CC0_COUNTERS,
  CC0_DOCO_UNIQUES,
  CC0_VERSION_UNIQUES,
  CC0_PROJECT_UNIQUES,
  CC0_SITE_UNIQUES,
  CC0_PANGO_HISTORY,
]);

/**
 * Groups already-published lines back into the shape the rules are applied to.
 *
 * Throws on a table it does not recognise, for the same reason `parseCc0` throws on a line it
 * cannot read: `refilterCc0` rebuilds the object from what this returns, so an unrecognised table
 * would be dropped, the content comparison would see a change, and the reissue would report a
 * successful withdrawal of rows it merely lost. Failing here holds the trigger row instead.
 */
export function cc0RowsFrom(lines: readonly Cc0Line[]): Cc0Rows {
  for (const line of lines) {
    if (!CC0_TABLES.has(line.table)) {
      throw new Error(`cc0 object carries a table this build does not know: ${line.table}`);
    }
  }
  return {
    counters: rowsOf(lines, CC0_COUNTERS),
    docoUniques: rowsOf(lines, CC0_DOCO_UNIQUES),
    versionUniques: rowsOf(lines, CC0_VERSION_UNIQUES),
    projectUniques: rowsOf(lines, CC0_PROJECT_UNIQUES),
    siteUniques: rowsOf(lines, CC0_SITE_UNIQUES),
    pango: rowsOf(lines, CC0_PANGO_HISTORY),
  };
}

/**
 * Re-applies today's publication rules to a day that is already published.
 *
 * This is what a reissue is: not a rebuild. The source is the object itself, so a day whose
 * database partitions have aged out is still correctable, and no figure can move for a reason
 * other than the rule that moved.
 *
 * The result is BUILT from the rules' output rather than selected out of the input, exactly as a
 * first publication is. Selecting would quietly lose any row a filter returns as a new object
 * rather than as the one it was given, and `mergedByKey` does precisely that when two rows share
 * a primary key.
 *
 * One gate is not re-applied and cannot be: the referrer host-naming threshold counts days across
 * the whole counter table, which ages out. The single-doco country rule is applied by the caller,
 * which has the database. A host that has already earned its name therefore keeps it.
 */
export function refilterCc0(lines: readonly Cc0Line[]): Cc0Line[] {
  const manifest = lines.find((line) => line.table === CC0_MANIFEST);
  if (manifest === undefined) throw new Error("cc0 object has no manifest");
  const rules = applyCc0Rules(cc0RowsFrom(lines));
  // The one honest place to assert the brand. These rows came out of a published object, so they
  // have already been moved; moving them again is the thing this path must never do.
  return cc0LinesFrom(manifest.row, {
    ...rules,
    counters: rules.counters as PublishedCounters,
  });
}

/** Where a day's current object always lives. Documented, and linked from the analytics doco. */
export function objectKeyFor(day: string): string {
  return `analytics/cc0/${day}.ndjson.gz`;
}

/** The manifest, which every revision of every day carries as its first line. */
export function manifestRow(
  day: string,
  revision: number,
  reason: string | null,
  incomplete: string | null,
): unknown {
  return {
    date: day,
    license: "CC0-1.0",
    format: "docolin-analytics-v1",
    breakdownFloor: BREAKDOWN_K,
    breakdownOffsetBound: PERTURB_BOUND,
    revision,
    revisedBecause: revision > 1 ? reason : null,
    // Why this day's rows are short, or null when nothing was lost. An object with no counter rows
    // otherwise says two different things with the same bytes: nobody read anything that day, and
    // docolin failed to record what they read. A consumer cannot tell them apart, and averaging the
    // second into a trend as if it were the first is the mistake this exists to prevent.
    incomplete,
    note: "Daily aggregate rows only: event counts and unique-reader cardinalities. Nothing in this file is a request log, a session identifier, a visitor hash, a raw unique-reader sketch, a search query, or an account identifier. The sketches behind these cardinalities stay in docolin's database and are never exported.",
    breakdownNote: `Rows carrying a bucket are approximate and read HIGH: each is moved upward by a fixed hidden offset of between 0 and ${String(PERTURB_BOUND)}, so that subtracting a contribution you sent yourself does not reveal one you did not. Upward only, so no published count falls under the ${String(BREAKDOWN_K)} floor and a reissue never withdraws a row for having been moved under it. The offset is fixed per subject, metric, bucket and day, so a figure never moves between revisions. Rows with an empty bucket are each metric's own total and are EXACT, as are per-version rows, so a metric's buckets will not sum to its total and the difference is that ladder's total offset. What this protects is one bucket within a ladder, not the ladder's sum. It is not differential privacy and carries no budget: it removes a cheap attack, it is not a guarantee.`,
  };
}

/** Restamps a withdrawn day's manifest, taking the day from the caller rather than the object. */
export function stampManifest(
  lines: readonly Cc0Line[],
  day: string,
  revision: number,
  reason: string,
): Cc0Line[] {
  // Carried forward from what is published rather than looked up again. A withdrawal narrows a
  // day; it never recovers the rows the rollup lost, so a day that went out incomplete stays
  // incomplete however many times its rules are re-applied.
  const published = lines.find((line) => line.table === CC0_MANIFEST)?.row as
    | { incomplete?: unknown }
    | undefined;
  const incomplete = typeof published?.incomplete === "string" ? published.incomplete : null;
  return lines.map((line) =>
    line.table === CC0_MANIFEST
      ? { table: CC0_MANIFEST, row: manifestRow(day, revision, reason, incomplete) }
      : line,
  );
}

/**
 * The revision an object says it is. Anything unreadable counts as the first.
 *
 * Bounded below `MAX_SAFE_INTEGER`, not at it: the caller ships this plus one, and past the
 * boundary that sum is no longer a safe integer, so the next read refuses it and falls back to 1.
 * The revision would go backwards, and it is the only signal a consumer gets that the object moved.
 */
export function publishedRevision(lines: readonly Cc0Line[]): number {
  const manifest = lines.find((line) => line.table === CC0_MANIFEST);
  const revision = (manifest?.row as { revision?: unknown } | undefined)?.revision;
  return typeof revision === "number" &&
    Number.isSafeInteger(revision) &&
    revision >= 1 &&
    revision < Number.MAX_SAFE_INTEGER
    ? revision
    : 1;
}
