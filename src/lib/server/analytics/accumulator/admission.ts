import { foldSketch, type Register } from "./hll";
import { bytes, int, materialize, setBit, text, type SqlStorageAdapter, type Row } from "./storage";

export interface Subject {
  scope: "site" | "project" | "doco";
  subjectId: string;
}
export interface Counter {
  class:
    | "doco_headlines"
    | "doco_versions"
    | "mcp"
    | "search"
    | "doco_breakdowns"
    | "search_breakdowns"
    | "mcp_breakdowns";
  subjectType: Subject["scope"] | "doco_version";
  subjectId: string;
  metric: string;
  bucket: string;
  n: number;
}
export interface Group {
  items: Counter[];
  views: { scope: string; subjectId: string }[];
}
export interface Batch {
  groups?: Group[];
  source: "browser" | "mcp";
  counters: Counter[];
  views?: Subject[];
  addressKey?: string | null;
  truncated?: boolean;
}
export interface Observation {
  scope: string;
  subjectId: string;
  group?: number;
  keyId: string;
  register: Register;
}

const columns = {
  doco_headlines: "doco_headline_keys",
  doco_versions: "doco_version_keys",
  search: "search_keys",
  doco_breakdowns: "doco_breakdown_keys",
  search_breakdowns: "search_breakdown_keys",
  mcp_breakdowns: "mcp_breakdown_keys",
  mcp: "mcp_keys",
} as const;
const TOTAL = 3_000_000 - 256;
const SECONDARY = 1_500_000 - 256;
const fields = [
  ...Object.values(columns),
  "hll_subjects",
  "cohort_hll_subjects",
  "daily_row_writes",
  "daily_non_headline_writes",
  "ingest_slots_lo",
  "ingest_slots_hi",
  "browser_ingest_slots_lo",
  "browser_ingest_slots_hi",
];
const update =
  "UPDATE day_meta SET capped_classes=?," + fields.map((f) => f + "=?").join(",") + " WHERE day=?";

// Each new key costs a row and a primary index entry. A batch shares one
// metadata update. A separate reserve covers metadata-only transitions.
export function admit(
  db: SqlStorageAdapter,
  meta: Row,
  day: string,
  slot: number,
  input: Batch,
  observations: Observation[],
): string[] {
  const original = materialize(db, day);
  const row = { ...original };
  const markers = new Set(text(row.capped_classes).split(",").filter(Boolean));
  setBit(row, "ingest_slots", slot);
  if (input.source === "browser") setBit(row, "browser_ingest_slots", slot);
  if (input.truncated) markers.add("mcp_batch_truncated");
  let charged = false,
    closed = false;
  function pay(fresh: boolean, secondary: boolean): boolean {
    if (closed) return false;
    const cost = (fresh ? 2 : 1) + (charged ? 0 : 1);
    const total = int(row.daily_row_writes) + cost;
    if (total > TOTAL) {
      markers.add("write_budget_exceeded");
      closed = true;
      return false;
    }
    if (secondary) {
      const next = int(row.daily_non_headline_writes) + cost;
      if (next > SECONDARY) {
        markers.add("non_headline_write_budget_exceeded");
        return false;
      }
      row.daily_non_headline_writes = next;
    }
    row.daily_row_writes = total;
    charged = true;
    return true;
  }
  function prepare(item: Counter): (() => Row[]) | null | undefined {
    if (closed) return null;
    if (!Number.isSafeInteger(item.n) || item.n <= 0) throw Error("Invalid counter");
    const key = [day, item.class, item.subjectType, item.subjectId, item.metric, item.bucket];
    const prior = db
      .exec(
        "SELECT n FROM counters WHERE day=? AND class=? AND subject_type=? AND subject_id=? AND metric=? AND bucket=?",
        ...key,
      )
      .at(0);
    const column = columns[item.class];
    const secondary = item.class !== "doco_headlines";
    if (!prior) {
      const limit = secondary
        ? int(meta[item.class + "_cap"] ?? 50_000)
        : int(row.pinned_doco_headlines_cap);
      if (int(row[column]) >= limit) {
        markers.add(item.class);
        return;
      }
      if (
        secondary &&
        !item.class.endsWith("_breakdowns") &&
        int(row.doco_version_keys) + int(row.search_keys) + int(row.mcp_keys) >=
          300_000 - int(row.pinned_doco_headlines_cap)
      ) {
        markers.add("staged_cap_exceeded");
        return;
      }
    }
    if (!pay(!prior, secondary)) return;
    if (!prior) row[column] = int(row[column]) + 1;
    return () =>
      db.exec(
        "INSERT INTO counters(day,class,subject_type,subject_id,metric,bucket,n) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET n=counters.n+excluded.n",
        ...key,
        item.n,
      );
  }
  for (const item of input.counters) if (item.class === "doco_headlines") prepare(item)?.();
  function sketch(view: Observation, cohort: boolean): void {
    if (markers.has("write_budget_exceeded")) return;
    if (!view.register.rank) return;
    const key = [day, view.scope, view.subjectId];
    const old = db
      .exec(
        "SELECT key_id, sketch FROM hll_sketches WHERE day=? AND scope=? AND subject_id=?",
        ...key,
      )
      .at(0);
    if (old && old.key_id !== view.keyId) throw Error("Key changed within day");
    if (cohort && !old) {
      const remaining = int(meta.cohort_hll_subjects_cap) - int(row.cohort_hll_subjects);
      // Keep room for the seven site-level contributor sketches even if
      // project or doco keys fill the catalogue budget first.
      if (
        remaining <= 0 ||
        (remaining <= 7 &&
          !view.scope.startsWith("site_") &&
          remaining <=
            7 -
              db.exec("SELECT scope FROM hll_sketches WHERE day=? AND scope GLOB 'site_*'", day)
                .length)
      ) {
        markers.add("cohort_hll_subjects");
        return;
      }
    }
    if (
      !cohort &&
      !old &&
      (int(row.hll_subjects) >= int(meta.hll_subjects_cap) ||
        (view.scope !== "site" &&
          int(row.hll_subjects) === int(meta.hll_subjects_cap) - 1 &&
          !db.exec("SELECT 1 FROM hll_sketches WHERE day=? AND scope='site' AND subject_id=''", day)
            .length))
    ) {
      markers.add("hll_subjects");
      return;
    }
    const blob = foldSketch(
      old ? bytes(old.sketch) : new Uint8Array([1]),
      view.keyId,
      view.register,
    );
    if (!blob || !pay(!old, cohort)) return;
    const column = cohort ? "cohort_hll_subjects" : "hll_subjects";
    if (!old) row[column] = int(row[column]) + 1;
    db.exec(
      "INSERT INTO hll_sketches(day,scope,subject_id,key_id,sketch) VALUES (?,?,?,?,?) ON CONFLICT DO UPDATE SET sketch=excluded.sketch",
      ...key,
      view.keyId,
      new Uint8Array(blob).buffer,
    );
  }
  for (const view of observations) if (view.group === undefined) sketch(view, false);
  for (const item of input.counters) if (item.class !== "doco_headlines") prepare(item)?.();
  // Search totals must succeed at all scopes before we count a rank.
  // A full breakdown budget can then drop the split without losing the total.
  function admitGroup(items: Counter[]): boolean {
    const before = { ...row },
      paid = charged;
    const writes = items.map(prepare);
    if (writes.some((write) => !write)) {
      Object.assign(row, before);
      charged = paid;
      return false;
    }
    for (const write of writes) write?.();
    return true;
  }
  for (const [index, group] of (input.groups ?? []).entries()) {
    let items = group.items;
    if (items.some((item) => item.class === "search")) {
      if (!admitGroup(items.filter((item) => item.class === "search"))) continue;
      items = items.filter((item) => item.class !== "search");
    }
    if (!admitGroup(items)) continue;
    for (const view of observations) if (view.group === index) sketch(view, true);
  }
  const capped = [...markers].sort();
  if (original.capped_classes !== capped.join(",") || fields.some((f) => row[f] !== original[f])) {
    db.exec(update, capped.join(","), ...fields.map((f) => int(row[f])), day);
    const warn = (field: string, cap: number): void => {
      if (int(original[field]) * 2 < cap && int(row[field]) * 2 >= cap)
        console.warn("analytics_capacity_half", day, field);
    };
    warn("daily_row_writes", TOTAL);
    warn("daily_non_headline_writes", SECONDARY);
    warn("hll_subjects", int(meta.hll_subjects_cap));
    warn("cohort_hll_subjects", int(meta.cohort_hll_subjects_cap));
    for (const [kind, field] of Object.entries(columns))
      warn(
        field,
        kind === "doco_headlines"
          ? int(row.pinned_doco_headlines_cap)
          : int(meta[kind + "_cap"] ?? 50000),
      );
  }
  return capped;
}
