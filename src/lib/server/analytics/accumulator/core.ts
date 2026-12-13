import { schema } from "./schema";
import { admit, type Batch, type Observation } from "./admission";
import { observe } from "./hll";
import {
  bytes,
  dayAt,
  int,
  materialize,
  optional,
  plusDays,
  setBit,
  text,
  validDay,
  type Row,
  type SqlStorageAdapter,
} from "./storage";
import { canonicalId } from "../recovery";

export interface Hold {
  opId: string;
  expectedGenerationId: string | null;
  expectedCurrentHoldOpId: string | null;
  rpcExpiresAtMs: number;
}
export type Fold = ({ canarySlot: { slotDay: string; slotIndex: number } } | Batch) & {
  rpcExpiresAtMs: number;
};
const expired = { status: "rpc_expired" } as const;
const mismatch = { status: "seal_mismatch" } as const;
interface Status {
  generationId: string | null;
  ingestStartDay: string | null;
  initializedAt: string | null;
  doObjectIdHex: string;
  doEnvFenceOpId: string | null;
  recoveryHoldOpId: string | null;
}
interface Completion {
  opId: string;
  generationId: string;
  ingestStartDay: string;
  completedAt: string;
}
type ErrorResult =
  | { status: "rpc_expired" }
  | { status: "recovery_held"; holdOpId: string; generationId: string | null };
function limit(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, int(n)));
}
function checkDay(day: string): void {
  if (!validDay(day)) throw Error("Invalid UTC date");
}

type OperatorFailure = typeof expired | { status: "hold_conflict"; holdOpId: string };
export interface Seal {
  status: "sealed";
  generationId: string;
  sealId: string;
  expectedCounterRows: number;
  expectedBreakdownRows: number;
  expectedHllRows: number;
  cappedClasses: string[];
  canarySlotsLo: number;
  canarySlotsHi: number;
  ingestSlotsLo: number;
  ingestSlotsHi: number;
  browserIngestSlotsLo: number;
  browserIngestSlotsHi: number;
}
export class Accumulator {
  readonly fence: string | null;
  private keys = new Map<number, { id: string; key: Promise<CryptoKey> }>();
  constructor(
    private readonly db: SqlStorageAdapter,
    private readonly objectId: string,
    fence?: string,
    private readonly clock: () => number = Date.now,
    private readonly emergencyBytes = 2 * 1024 ** 3,
  ) {
    const trimmed = fence?.trim();
    this.fence = trimmed === "" ? null : (trimmed ?? null);
    if (!this.fence)
      db.transactionSync(() => {
        if (!this.meta()) this.initialize(null);
        if (!this.meta()?.recovery_hold_op_id) this.sweep(this.clock());
      });
  }
  private meta(): Row | undefined {
    if (!this.db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='do_meta'").length)
      return;
    return this.db.exec("SELECT * FROM do_meta WHERE id=1")[0];
  }
  private initialize(hold: string | null): void {
    for (const stmt of schema.split(";\n")) if (stmt.trim()) this.db.exec(stmt);
    this.db.exec(
      "INSERT INTO do_meta(id,generation_id,initialized_at,recovery_hold_op_id) VALUES(1,?,?,?)",
      crypto.randomUUID(),
      new Date(this.clock()).toISOString(),
      hold,
    );
  }
  getStatus(): Status {
    const meta = this.meta();
    return {
      doObjectIdHex: this.objectId,
      generationId: optional(meta?.generation_id),
      initializedAt: optional(meta?.initialized_at),
      ingestStartDay: optional(meta?.ingest_start_day),
      recoveryHoldOpId: optional(meta?.recovery_hold_op_id),
      doEnvFenceOpId: this.fence,
    };
  }
  getRecoveryOp(opId: string): {
    currentGenerationId: string | null;
    saved: Completion | null;
    doObjectIdHex: string;
    doEnvFenceOpId: string | null;
    recoveryHoldOpId: string | null;
  } {
    const { generationId, doObjectIdHex, doEnvFenceOpId, recoveryHoldOpId } = this.getStatus();
    const saved = generationId
      ? this.db.exec("SELECT * FROM completed_recovery_ops WHERE op_id=?", opId)[0]
      : undefined;
    return {
      currentGenerationId: generationId,
      doObjectIdHex,
      doEnvFenceOpId,
      recoveryHoldOpId,
      saved: saved
        ? {
            opId,
            generationId: text(saved.generation_id),
            ingestStartDay: text(saved.ingest_start_day),
            completedAt: text(saved.completed_at),
          }
        : null,
    };
  }
  private sweep(ms: number): void {
    const year = new Date(ms).getUTCFullYear();
    if (ms < Date.UTC(year, 0, 1, 0, 5)) return;
    this.db.exec("DELETE FROM epoch_keys WHERE year<?", year);
    for (const y of this.keys.keys()) if (y < year) this.keys.delete(y);
  }
  private annual(year: number, now: number): { id: string; key: Promise<CryptoKey> } {
    const cached = this.keys.get(year);
    if (cached) return cached;
    const read = (): Row | undefined =>
      this.db.exec("SELECT key_id,key_bytes FROM epoch_keys WHERE year=?", year)[0];
    let row = read();
    if (!row) {
      this.db.exec(
        "INSERT OR IGNORE INTO epoch_keys(year,key_id,key_bytes,created_at) VALUES (?,?,?,?)",
        year,
        crypto.randomUUID(),
        crypto.getRandomValues(new Uint8Array(32)).buffer,
        new Date(now).toISOString(),
      );
      row = read();
    }
    if (!row) throw Error("Missing annual key");
    const item = {
      id: text(row.key_id),
      key: crypto.subtle.importKey(
        "raw",
        bytes(row.key_bytes),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      ),
    };
    this.keys.set(year, item);
    return item;
  }
  private ordinary<T>(deadline: number, run: (meta: Row, now: number) => T): T | ErrorResult {
    return this.db.transactionSync(() => {
      const now = this.clock();
      const meta = this.meta();
      const hold = this.fence ?? optional(meta?.recovery_hold_op_id);
      if (hold)
        return {
          status: "recovery_held",
          holdOpId: hold,
          generationId: optional(meta?.generation_id),
        } as const;
      if (!Number.isSafeInteger(deadline) || now > deadline) return expired;
      if (!meta) throw Error("Missing accumulator metadata");
      this.sweep(now);
      return run(meta, now);
    });
  }
  activate(
    startDay: string,
    expected: string,
    deadline: number,
  ):
    | ErrorResult
    | { status: "generation_changed" }
    | { status: "activated"; generationId: string; ingestStartDay: string; initializedAt: string } {
    return this.ordinary(deadline, (meta, now) => {
      if (meta.generation_id !== expected) return { status: "generation_changed" } as const;
      checkDay(startDay);
      if (!meta.ingest_start_day) {
        if (startDay <= dayAt(now)) throw Error("Activation requires a future UTC day");
        this.db.exec("UPDATE do_meta SET ingest_start_day=? WHERE id=1", startDay);
      }
      return {
        status: "activated",
        generationId: expected,
        initializedAt: text(meta.initialized_at),
        ingestStartDay: optional(meta.ingest_start_day) ?? startDay,
      } as const;
    });
  }
  private operator<T>(opId: string, deadline: number, run: () => T): T | OperatorFailure {
    if (!canonicalId(opId)) throw Error("Invalid operation");
    return this.db.transactionSync(() => {
      if (!Number.isSafeInteger(deadline) || this.clock() > deadline) return expired;
      if (this.fence && this.fence !== opId)
        return { status: "hold_conflict", holdOpId: this.fence } as const;
      return run();
    });
  }
  setRecoveryHold(input: Hold):
    | OperatorFailure
    | {
        status: "generation_mismatch";
        currentGenerationId: string | null;
        currentHoldOpId: string | null;
      }
    | { status: "held"; holdOpId: string }
    | (Completion & {
        status: "already_completed";
        currentGenerationId: string | null;
        superseded: boolean;
      }) {
    const { opId, expectedGenerationId, expectedCurrentHoldOpId } = input;
    return this.operator(opId, input.rpcExpiresAtMs, () => {
      const { saved, currentGenerationId, recoveryHoldOpId: hold } = this.getRecoveryOp(opId);
      if (saved)
        return {
          status: "already_completed",
          ...saved,
          currentGenerationId,
          superseded: saved.generationId !== currentGenerationId,
        } as const;
      if (
        currentGenerationId !== expectedGenerationId ||
        (!currentGenerationId && expectedCurrentHoldOpId !== null)
      )
        return {
          status: "generation_mismatch",
          currentGenerationId,
          currentHoldOpId: hold,
        } as const;
      if (hold && hold !== opId && hold !== expectedCurrentHoldOpId)
        return { status: "hold_conflict", holdOpId: hold } as const;
      if (!currentGenerationId) this.initialize(opId);
      else if (hold !== opId)
        this.db.exec("UPDATE do_meta SET recovery_hold_op_id=? WHERE id=1", opId);
      return { status: "held", holdOpId: opId } as const;
    });
  }
  completeRecovery(
    opId: string,
    minimumStartDay: string,
    deadline: number,
  ):
    | OperatorFailure
    | { status: "hold_mismatch" }
    | {
        status: "superseded_recovery";
        savedGenerationId: string;
        currentGenerationId: string | null;
      }
    | (Completion & { status: "completed" }) {
    return this.operator(opId, deadline, () => {
      const { saved, currentGenerationId, recoveryHoldOpId: hold } = this.getRecoveryOp(opId);
      if (saved) {
        if (hold === opId) this.db.exec("UPDATE do_meta SET recovery_hold_op_id=NULL WHERE id=1");
        if (saved.generationId !== currentGenerationId || (hold && hold !== opId))
          return {
            status: "superseded_recovery",
            savedGenerationId: saved.generationId,
            currentGenerationId,
          } as const;
        return { status: "completed", ...saved } as const;
      }
      if (hold !== opId) return { status: "hold_mismatch" } as const;
      checkDay(minimumStartDay);
      const now = this.clock(),
        tomorrow = plusDays(dayAt(now), 1);
      const start = minimumStartDay > tomorrow ? minimumStartDay : tomorrow;
      const completedAt = new Date(now).toISOString(),
        generationId = crypto.randomUUID();
      this.db.exec(
        "UPDATE do_meta SET generation_id=?,initialized_at=?,ingest_start_day=?,recovery_hold_op_id=NULL WHERE id=1",
        generationId,
        completedAt,
        start,
      );
      this.db.exec(
        "INSERT INTO completed_recovery_ops VALUES(?,?,?,?)",
        opId,
        generationId,
        start,
        completedAt,
      );
      this.db.exec("DELETE FROM counters");
      this.db.exec("DELETE FROM hll_sketches");
      this.db.exec("DELETE FROM day_meta WHERE flushed=0");
      return {
        status: "completed",
        opId,
        generationId,
        ingestStartDay: start,
        completedAt,
      } as const;
    });
  }
  async fold(input: Fold): Promise<
    | ErrorResult
    | {
        status:
          | "generation_mismatch"
          | "do_not_activated"
          | "pre_activation"
          | "stale_slot_ignored"
          | "key_changed"
          | "recorded"
          | "already_recorded";
        generationId: string;
        cappedClasses?: string[];
      }
  > {
    const canary = "canarySlot" in input ? input.canarySlot : null;
    const batch = "source" in input ? input : null;
    const subjects = [
      ...(batch?.views ?? []),
      ...(batch?.groups ?? []).flatMap((g, group) => g.views.map((v) => ({ ...v, group }))),
    ];
    const prepared = this.ordinary(input.rpcExpiresAtMs, (meta, now) => {
      const year = new Date(now).getUTCFullYear();
      const day = canary?.slotDay ?? dayAt(now);
      checkDay(day);
      const generationId = text(meta.generation_id);
      if (!meta.ingest_start_day) return { status: "do_not_activated", generationId } as const;
      if (day < text(meta.ingest_start_day))
        return { status: "pre_activation", generationId } as const;
      const annual = batch?.addressKey && subjects.length ? this.annual(year, now) : null;
      return {
        status: "ready",
        annual,
        generationId,
        day,
        year,
        slot: canary?.slotIndex ?? Math.floor((now % 86400000) / 900000),
      } as const;
    });
    if (prepared.status !== "ready") return prepared;
    const { annual, generationId, year, day, slot } = prepared;
    let observations: Observation[] = [];
    if (annual && batch?.addressKey && subjects.length) {
      const key = await annual.key,
        address = batch.addressKey;
      observations = await Promise.all(
        subjects.map(async (v) => ({
          ...v,
          keyId: annual.id,
          register: await observe(key, v.scope, year, v.subjectId, address),
        })),
      );
    }
    return this.ordinary(input.rpcExpiresAtMs, (meta, now) => {
      if (meta.generation_id !== generationId)
        return { status: "generation_mismatch", generationId } as const;
      if (!meta.ingest_start_day || day < text(meta.ingest_start_day))
        return { status: "pre_activation", generationId } as const;
      const row = this.db.exec("SELECT sealed,flushed FROM day_meta WHERE day=?", day).at(0);
      if (
        (meta.pruned_through_day && day <= text(meta.pruned_through_day)) ||
        row?.sealed ||
        row?.flushed ||
        (canary && Math.abs(now - Date.parse(day) - slot * 900000) > 900000)
      )
        return { status: "stale_slot_ignored", generationId } as const;
      if (
        annual &&
        this.db.exec("SELECT key_id FROM epoch_keys WHERE year=?", year)[0]?.key_id !== annual.id
      )
        return { status: "key_changed", generationId } as const;
      if (batch)
        return {
          status: "recorded",
          generationId,
          cappedClasses: admit(this.db, meta, day, slot, batch, observations),
        } as const;
      const m = materialize(this.db, day),
        lo = int(m.canary_slots_lo),
        hi = int(m.canary_slots_hi);
      setBit(m, "canary_slots", slot);
      if (lo === m.canary_slots_lo && hi === m.canary_slots_hi)
        return { status: "already_recorded", generationId } as const;
      this.db.exec(
        "UPDATE day_meta SET canary_slots_lo=?,canary_slots_hi=? WHERE day=?",
        int(m.canary_slots_lo),
        int(m.canary_slots_hi),
        day,
      );
      return { status: "recorded", generationId } as const;
    });
  }
  updateCapacityCaps(
    docos: number,
    projects: number,
    versions: number,
    deadline: number,
  ): ErrorResult | { status: "updated" } {
    return this.ordinary(deadline, () => {
      this.db.exec(
        "UPDATE do_meta SET doco_headlines_cap=?,doco_versions_cap=?,search_cap=?,hll_subjects_cap=?,cohort_hll_subjects_cap=? WHERE id=1",
        limit(24 * (docos + projects + 1), 150000, 200000),
        limit(8 * versions, 50000, 150000),
        limit(4 * (docos + projects + 10), 50000, 100000),
        limit(2 * (docos + projects + 10), 50000, 100000),
        limit(2 * (2 * docos + 3 * projects + 10), 100000, 200000),
      );
      return { status: "updated" } as const;
    });
  }
  pruneExpiredDays(
    cutoffDay: string,
    todayUtc: string,
    deadline: number,
  ):
    | ErrorResult
    | { status: "already_pruned" | "pruned"; prunedThroughDay: string; databaseSizeBytes: number } {
    return this.ordinary(deadline, (meta) => {
      if (plusDays(todayUtc, -14) !== cutoffDay) throw Error("Inconsistent cutoff");
      const last = optional(meta.last_prune_utc_day),
        prior = optional(meta.pruned_through_day),
        through = plusDays(cutoffDay, -1);
      if (last && last >= todayUtc && prior && prior >= through)
        return {
          status: "already_pruned",
          prunedThroughDay: prior,
          databaseSizeBytes: this.db.getDatabaseSizeBytes(),
        } as const;
      let watermark = prior && prior > through ? prior : through;
      const discard = (date: string): void => {
        this.db.exec("DELETE FROM counters WHERE day<=?", date);
        this.db.exec("DELETE FROM hll_sketches WHERE day<=?", date);
        this.db.exec("DELETE FROM day_meta WHERE day<=?", date);
      };
      discard(watermark);
      const size = this.db.getDatabaseSizeBytes();
      if (size > 500 * 1024 ** 2) console.warn("analytics_storage_pressure", size);
      if (size > this.emergencyBytes) {
        for (const { day } of this.db.exec("SELECT day FROM day_meta ORDER BY day")) {
          watermark = text(day);
          discard(watermark);
          if (this.db.getDatabaseSizeBytes() <= this.emergencyBytes) break;
        }
      }
      this.db.exec(
        "UPDATE do_meta SET pruned_through_day=?,last_prune_utc_day=? WHERE id=1",
        watermark,
        last && last > todayUtc ? last : todayUtc,
      );
      return { status: "pruned", prunedThroughDay: watermark, databaseSizeBytes: size } as const;
    });
  }
  sealDay(
    day: string,
    expected: string,
    cutoff: string,
    deadline: number,
  ):
    | ErrorResult
    | Seal
    | { status: "cold_do_unknown"; reason: string }
    | { status: "already_flushed" } {
    return this.ordinary(deadline, (meta, now) => {
      checkDay(day);
      checkDay(cutoff);
      const unknown = (reason: string) => ({ status: "cold_do_unknown", reason }) as const;
      if (meta.generation_id !== expected) return unknown("generation_mismatch");
      if (!meta.ingest_start_day || day < text(meta.ingest_start_day))
        return unknown("not_started");
      if (Date.parse(text(meta.initialized_at)) > Date.parse(day)) return unknown("midday_init");
      if (day >= dayAt(now - 300000)) return unknown("not_ready");
      if (
        (meta.pruned_through_day && day <= text(meta.pruned_through_day)) ||
        (day < cutoff && !this.db.exec("SELECT 1 FROM day_meta WHERE day=?", day).length)
      )
        return unknown("pruned_expired");
      let row = materialize(this.db, day);
      if (row.flushed) return { status: "already_flushed" } as const;
      if (!row.sealed) {
        this.db.exec(
          "UPDATE day_meta SET sealed=1,seal_id=?,expected_counter_rows=doco_headline_keys+doco_version_keys+search_keys+mcp_keys,expected_breakdown_rows=doco_breakdown_keys+search_breakdown_keys+mcp_breakdown_keys,expected_hll_rows=(SELECT count(*) FROM hll_sketches WHERE day=?) WHERE day=?",
          crypto.randomUUID(),
          day,
          day,
        );
        row = materialize(this.db, day);
      }
      return {
        status: "sealed",
        generationId: expected,
        sealId: text(row.seal_id),
        expectedCounterRows: int(row.expected_counter_rows),
        expectedBreakdownRows: int(row.expected_breakdown_rows),
        expectedHllRows: int(row.expected_hll_rows),
        cappedClasses: text(row.capped_classes).split(",").filter(Boolean),
        canarySlotsLo: int(row.canary_slots_lo),
        canarySlotsHi: int(row.canary_slots_hi),
        ingestSlotsLo: int(row.ingest_slots_lo),
        ingestSlotsHi: int(row.ingest_slots_hi),
        browserIngestSlotsLo: int(row.browser_ingest_slots_lo),
        browserIngestSlotsHi: int(row.browser_ingest_slots_hi),
      } as const;
    });
  }
  readPage(
    day: string,
    generation: string,
    seal: string,
    kind: "counters" | "hll" | "breakdowns",
    cursor: string | null,
  ):
    | { status: "recovery_held" | "seal_invalidated" }
    | { status: "page"; rows: Row[]; cursor: string | null } {
    const status = this.getStatus();
    if (status.recoveryHoldOpId || this.fence) return { status: "recovery_held" } as const;
    if (
      status.generationId !== generation ||
      !this.db.exec(
        "SELECT 1 FROM day_meta WHERE day=? AND sealed=1 AND flushed=0 AND seal_id=?",
        day,
        seal,
      ).length
    )
      return { status: "seal_invalidated" } as const;
    const hll = kind === "hll";
    const table = hll ? "hll_sketches" : "counters";
    const columns = hll
      ? ["scope", "subject_id"]
      : ["class", "subject_type", "subject_id", "metric", "bucket"];
    const order = columns.join(",");
    const next = " AND (" + order + ") > (" + columns.map(() => "?").join(",") + ")";
    const rows: Row[] = [];
    let after: string[] = [];
    if (cursor !== null) {
      const key: unknown = JSON.parse(cursor);
      if (!Array.isArray(key) || key.length !== columns.length) throw Error("Invalid page cursor");
      after = key.map(text);
    }
    // Read sketches in bounded slices. A sparse page may contain 2,000
    // subjects, but a dense page must never exceed 256 KiB of raw blobs.
    const pageSize = kind === "breakdowns" ? 5000 : 2000;
    const filter = hll
      ? ""
      : kind === "breakdowns"
        ? " AND class IN ('doco_breakdowns','search_breakdowns','mcp_breakdowns')"
        : " AND class IN ('doco_headlines','doco_versions','search','mcp')";
    let remaining = 256 * 1024;
    for (;;) {
      const limit = Math.min(hll ? 128 : pageSize + 1, pageSize + 1 - rows.length);
      const slice = this.db.exec(
        "SELECT * FROM " +
          table +
          " WHERE day=?" +
          filter +
          (after.length ? next : "") +
          " ORDER BY " +
          order +
          " LIMIT ?",
        day,
        ...after,
        limit,
      );
      for (const row of slice) {
        const blob = hll ? bytes(row.sketch) : null;
        if (rows.length === pageSize || (blob && blob.byteLength > remaining)) {
          if (!rows.length) throw Error("Oversized sketch");
          return { status: "page", rows, cursor: JSON.stringify(after) } as const;
        }
        if (blob) {
          remaining -= blob.byteLength;
          row.sketch = blob;
        }
        rows.push(row);
        after = columns.map((c) => text(row[c]));
      }
      if (slice.length < limit) return { status: "page", rows, cursor: null } as const;
    }
  }
  ackFlushedDay(
    day: string,
    generation: string,
    seal: string | null,
    deadline: number,
  ):
    | ErrorResult
    | {
        status:
          | "acked"
          | "wrong_generation"
          | "missing_in_retained_horizon"
          | "already_acked"
          | "safely_pruned"
          | "seal_mismatch";
      } {
    return this.ordinary(deadline, (meta) => {
      if (meta.generation_id !== generation) return { status: "wrong_generation" } as const;
      const row = this.db.exec("SELECT seal_id,flushed FROM day_meta WHERE day=?", day).at(0);
      if (!row)
        return meta.pruned_through_day && text(meta.pruned_through_day) >= day
          ? ({ status: "safely_pruned" } as const)
          : ({ status: "missing_in_retained_horizon" } as const);
      if (!seal || row.seal_id !== seal) return mismatch;
      if (row.flushed) return { status: "already_acked" } as const;
      this.db.exec("DELETE FROM counters WHERE day=?", day);
      this.db.exec("DELETE FROM hll_sketches WHERE day=?", day);
      this.db.exec("UPDATE day_meta SET flushed=1 WHERE day=?", day);
      return { status: "acked" } as const;
    });
  }
}
