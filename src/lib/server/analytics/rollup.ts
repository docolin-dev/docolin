import { and, DrizzleQueryError, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { analyticsFlushProgress as stages, analyticsDays } from "../db/schema/analytics";
import {
  bounded,
  CommitUnknown,
  Timeout,
  withBoundedPromotion,
  withBoundedAnalyticsRead,
  withBoundedAnalyticsTx,
  type Tx,
} from "./db";
import { Failure, type Context } from "./types";
import { plusDays, type Row } from "./accumulator/storage";
import { metadata, storeMeta, clearStage, type Metadata } from "./metadata";
import {
  confirmWipe,
  stagePage,
  prepareSettlement,
  pruneAnalyticsDays,
  frontier,
  Retry,
  type Stage,
  type StagedBreakdowns,
} from "./settle";

const slotMs = 15 * 60_000;
const failureWindowMs = 2 * slotMs;
const payload = z.strictObject({
  canaryProbeStatus: z
    .strictObject({
      status: z.enum([
        "recorded",
        "already_recorded",
        "pre_activation",
        "stale_slot_ignored",
        "recovery_held",
      ]),
      generationId: z.string().min(1).nullable(),
    })
    .refine((v) => v.generationId !== null || v.status === "recovery_held")
    .optional(),
  canaryFailure: z
    .strictObject({
      day: z.iso.date(),
      slotIndex: z.int().min(0).max(95),
      outcome: z.enum(["disabled", "do_not_activated", "token_secret_unconfigured"]),
      generationId: z.string().min(1).nullable(),
    })
    .optional(),
  scheduledStartedAtMs: z.number().int().positive().optional(),
  manual: z.literal(true).optional(),
});
type Input = z.infer<typeof payload>;
export async function parseRollup(request: Request): Promise<Input> {
  const parsed = payload.safeParse(await request.json().catch(() => null));
  if (!parsed.success || (!parsed.data.manual && !parsed.data.scheduledStartedAtMs))
    throw new Failure("invalid_schedule", 400);
  return parsed.data;
}

export async function observePango(tx: Tx): Promise<void> {
  const meta = await metadata(tx);
  if (meta.pango_history_enabled !== "true") return;
  const [{ day }] = (
    await tx.execute<{ day: string }>(
      sql`select (clock_timestamp() at time zone 'UTC')::date::text as day`,
    )
  ).rows;
  if (meta.pango_history_last_day && meta.pango_history_last_day >= day) return;
  await tx.execute(
    sql`insert into pango_observation_days(day) values(${day}) on conflict do nothing`,
  );
  await tx.execute(sql`
  INSERT INTO pango_history (version_id, day, score, stamp_count)
  SELECT v.id, ${day}::date, v.verification_score, v.verification_stamp_count
  FROM versions v
  INNER JOIN docos d ON d.id = v.doco_id
  INNER JOIN git_sources gs ON gs.id = d.git_source_id AND gs.project_id = d.project_id
  INNER JOIN projects p ON p.id = d.project_id
  INNER JOIN versions lv ON lv.id = d.latest_published_version_id AND lv.doco_id = d.id
  LEFT JOIN LATERAL (
    SELECT ph.version_id, ph.score, ph.stamp_count
    FROM pango_history ph
    WHERE ph.version_id = v.id
    ORDER BY ph.day DESC
    LIMIT 1
  ) l ON true
  WHERE d.git_source_id IS NOT NULL
    AND d.path_in_source IS NOT NULL
    AND (
      l.version_id IS NULL
      OR v.verification_score IS DISTINCT FROM l.score
      OR v.verification_stamp_count IS DISTINCT FROM l.stamp_count
    )
  ON CONFLICT (version_id, day) DO NOTHING`);
  await storeMeta(tx, { pango_history_last_day: day });
}

async function currentStage(tx: Tx, day: string, lock = false): Promise<Stage | undefined> {
  const query = tx.select().from(stages).where(eq(stages.day, day));
  return (await (lock ? query.for("update") : query)).at(0);
}
function complete(
  stage: Stage | undefined,
  generation: string,
): stage is Stage & { countersDone: true; hllDone: true } {
  return stage?.generationId === generation && stage.countersDone && stage.hllDone;
}
// A local cutoff before work or while waiting for an RPC, never a DB timeout.
export class Deadline extends Timeout {}

type Outcome = Pick<typeof analyticsDays.$inferSelect, "day" | "status" | "attempts">;
async function dayOutcomes(tx: Tx, day: string): Promise<Map<string, Outcome>> {
  const { rows } = await tx.execute<Outcome>(
    sql`select day::text, status, attempts from analytics_days
        where day between ${day}::date - 2 and ${day}::date`,
  );
  return new Map(rows.map((row) => [row.day, row]));
}

export { Retry };
interface Ack {
  day: string;
  doGenerationId: string | null;
  doSealId: string | null;
}
export async function rollup(ctx: Context, input: Input): Promise<Record<string, unknown>> {
  const { target, rpc } = ctx;
  const start = Math.min(ctx.started, input.scheduledStartedAtMs ?? ctx.started);
  const deadline = start + 20000;
  function check(): void {
    if (Date.now() >= deadline) throw new Deadline();
  }
  function call<T>(fn: (expires: number) => Promise<T>, until = deadline): Promise<T> {
    check();
    // Only our own timer signals a clean staging cutoff. A rejection
    // from the RPC itself remains observable even at the deadline.
    return bounded(until, () => fn(Math.min(Date.now() + 15000, start + 35000)), Deadline);
  }
  if (Date.now() >= deadline) return { skipped: "deadline_exceeded" };
  try {
    await withBoundedAnalyticsTx(target, observePango, "pango");
  } catch {
    console.error("pango_history_failed");
  }
  check();
  const initial = await withBoundedAnalyticsRead(target, async (tx) => {
    const meta = await metadata(tx);
    const [clock] = (
      await tx.execute<{ today: string; latest: string; clockMs: number }>(
        sql`with t as (select clock_timestamp() at time zone 'UTC' as stamp) select stamp::date::text today, (extract(epoch from stamp)*1000)::double precision as "clockMs",((stamp-interval '5 minutes')::date-1)::text latest from t`,
      )
    ).rows;
    return { meta, ...clock };
  });
  const { meta, today, latest, clockMs } = initial;
  const first = meta.analytics_start_day,
    epoch = meta.analytics_epoch,
    generation = meta.analytics_do_generation_id;
  const probe = input.canaryProbeStatus,
    failure = input.canaryFailure;
  if (!meta.analytics_recovery_hold) {
    if (probe?.status === "recovery_held") console.error("do_hold_orphaned");
    const live = probe?.generationId ?? failure?.generationId;
    if (first && (failure?.outcome === "do_not_activated" || (live && live !== generation)))
      console.error("do_generation_drift");
  }
  if (!first || meta.analytics_recovery_hold || meta.analytics_wipe_paused === "true")
    return { skipped: "inactive" };
  if (failure?.outcome === "token_secret_unconfigured")
    console.error("browser_token_secret_unconfigured");
  if (!generation || !epoch) throw new Failure("inconsistent_activation", 503);
  const locked = async <T>(
    day: string | null,
    fn: (tx: Tx, m: Metadata) => Promise<T>,
  ): Promise<T> => {
    check();
    return withBoundedAnalyticsTx(target, async (tx) => {
      const fresh = await metadata(tx);
      if (
        fresh.analytics_recovery_hold ||
        fresh.analytics_wipe_paused === "true" ||
        fresh.analytics_epoch !== epoch ||
        fresh.analytics_do_generation_id !== generation ||
        fresh.analytics_start_day !== first ||
        fresh.analytics_do_object_id_hex !== meta.analytics_do_object_id_hex
      )
        throw new Retry();
      if (day && (await frontier(tx, first)) !== day) throw new Retry();
      return fn(tx, fresh);
    });
  };
  if (failure)
    await locked(null, async (tx, m) => {
      const { day, slotIndex, outcome, generationId } = failure;
      const time = Date.parse(day) + slotIndex * slotMs;
      if (
        !m.analytics_generation_start_day ||
        day < m.analytics_generation_start_day ||
        !m.analytics_generation_activated_at ||
        !(time >= Date.parse(m.analytics_generation_activated_at)) ||
        (outcome !== "do_not_activated" && generationId !== null && generationId !== generation)
      )
        return;
      await tx.execute(sql`insert into analytics_canary_failures(day,slot_index,do_generation_id,outcome)
     select ${day}::date,${slotIndex},${generation},${outcome} where abs(extract(epoch from clock_timestamp())*1000-${time}::bigint)<=${failureWindowMs}
     and not exists(select from analytics_days where day=${day} and status in ('settled','lost'))
     on conflict(day,slot_index,do_generation_id) do update set outcome=excluded.outcome where analytics_canary_failures.outcome='token_secret_unconfigured'`);
    });
  const pause = async (reason: string): Promise<void> => {
    await locked(null, (tx) => storeMeta(tx, { analytics_wipe_paused: "true" }));
    console.error(reason);
  };
  if (meta.analytics_do_object_id_hex !== ctx.id) {
    await pause("do_instance_misrouted");
    return { skipped: "do_instance_misrouted" };
  }
  async function orphan(): Promise<never> {
    check();
    const hold = await withBoundedAnalyticsRead(
      target,
      async (tx) => (await metadata(tx)).analytics_recovery_hold,
    );
    if (!hold) console.error("do_hold_orphaned");
    throw new Retry();
  }
  check();
  const pending = await withBoundedAnalyticsRead(target, (tx) =>
    tx
      .select()
      .from(analyticsDays)
      .where(and(eq(analyticsDays.doAcked, false), sql`status in ('settled','lost')`))
      .orderBy(analyticsDays.ackAttempts, analyticsDays.day)
      .limit(5),
  );
  // Share four seconds of local RPC wait across the queue, a due refresh
  // and post-commit acks. On a late tick reserve time for the frontier.
  const maxDays = 2;
  const maintenanceDue = meta.analytics_maintenance_day !== today;
  let optionalMs = 4000;
  let remaining = pending.length + (maintenanceDue ? 1 : 0) + maxDays;
  const skipped = Symbol();
  const localTimeout = { status: "local_timeout" } as const;
  async function optional<T>(
    failure: "do_ack_failed" | "do_caps_failed",
    fn: (expires: number) => Promise<T>,
  ): Promise<T | typeof skipped | typeof localTimeout | undefined> {
    check();
    const now = Date.now();
    const wait = Math.floor(Math.min(optionalMs, (deadline - now) / 2) / remaining);
    remaining--;
    if (wait <= 0) return skipped;
    try {
      return await call(fn, now + wait);
    } catch (error) {
      if (error instanceof Deadline) {
        // An ack may still finish remotely. At the outer cutoff we cannot
        // record the attempt, so keep the immediate alert in that case.
        if (failure === "do_ack_failed" && Date.now() < deadline) return localTimeout;
        console.error(failure, "timeout");
      } else if (error instanceof Timeout) throw error;
      else console.error(failure);
      return undefined;
    } finally {
      optionalMs -= Math.max(0, Date.now() - now);
    }
  }
  async function ack(row: Ack): Promise<void> {
    const { day, doGenerationId: g, doSealId: seal } = row;
    if (!g) throw new Failure("invalid_ack", 503);
    // A lost reply may mean the DO already deleted the rows. Leave this
    // tuple queued until a positive reply, without blocking other days.
    const response = await optional("do_ack_failed", (expires) =>
      rpc.ackFlushedDay(day, g, seal, expires),
    );
    if (response === skipped) return;
    const status = response?.status ?? "do_ack_failed";
    if (status === "recovery_held") return orphan();
    if (status === "rpc_expired") throw new Retry();
    const ok =
      ["acked", "already_acked", "safely_pruned"].includes(status) ||
      (status === "wrong_generation" && g !== generation);
    if (!ok && response && response !== localTimeout)
      console.error(
        ["seal_mismatch", "missing_in_retained_horizon", "wrong_generation"].includes(status)
          ? status
          : "do_ack_failed",
      );
    const attempts = await locked(null, async (tx) => {
      const { rows } = await tx.execute<{
        ack_attempts: number;
      }>(sql`update analytics_days set do_acked=${ok},ack_attempts=least(32767,ack_attempts+${ok ? 0 : 1}),updated_at=now()
 where day=${day} and status in ('settled','lost') and do_generation_id=${g} and do_seal_id is not distinct from ${seal} and do_acked=false
 returning ack_attempts`);
      return rows.at(0)?.ack_attempts;
    });
    // Only a confirmed update for this still-pending tuple counts.
    if (response === localTimeout && attempts !== undefined && attempts >= 2)
      console.error("do_ack_failed", "timeout");
  }
  for (const row of pending) await ack(row);
  const cutoff = plusDays(today, -14);
  const prune = await call((expires) => rpc.pruneExpiredDays(cutoff, today, expires)).catch(
    (error: unknown) => {
      console.error("do_prune_failed");
      throw error;
    },
  );
  if (prune.status === "recovery_held") return orphan();
  if (prune.status === "rpc_expired") {
    console.error("do_prune_failed");
    throw new Retry();
  }

  // Give maintenance one opportunity even if staging fills the page budget
  // or promotion stalls. An ambiguous commit exits without a second attempt.
  if (maintenanceDue) {
    let retaining = false;
    const sizes = await locked(null, async (tx, m) => {
      if (m.analytics_maintenance_day === today) return;
      retaining = true;
      const [result] = (
        await tx.execute<{
          day: string;
          docos: number;
          projects: number;
          versions: number;
        }>(sql`with eligible as (select d.id from docos d join git_sources gs on gs.id=d.git_source_id and gs.project_id=d.project_id join projects p on p.id=d.project_id join versions v on v.id=d.latest_published_version_id and v.doco_id=d.id where d.path_in_source is not null)
 select (clock_timestamp() at time zone 'UTC')::date::text as day,(select count(*)::int from eligible) docos,(select count(distinct project_id)::int from git_sources) projects,(select count(*)::int from versions v join eligible on eligible.id=v.doco_id) versions`)
      ).rows;
      await pruneAnalyticsDays(tx, result.day);
      return result;
    }).catch((error: unknown) => {
      // An isolated SQL failure rolls back maintenance. Preserve all guard,
      // timeout and uncertain-commit exits, and retry retention next tick.
      if (!retaining || !(error instanceof DrizzleQueryError)) throw error;
      console.error("analytics_retention_failed");
      return undefined;
    });
    if (sizes) {
      const response = await optional("do_caps_failed", (expires) =>
        rpc.updateCapacityCaps(sizes.docos, sizes.projects, sizes.versions, expires),
      );
      const status = response === skipped ? undefined : response?.status;
      if (status === "recovery_held") return orphan();
      if (status === "updated")
        await locked(null, (tx) => storeMeta(tx, { analytics_maintenance_day: sizes.day }));
    }
  }

  let pages = 0,
    processed = 0;
  for (let i = 0; i < maxDays; i++) {
    check();
    const { day, stage, outcomes } = await withBoundedAnalyticsRead(target, async (tx) => {
      const day = await frontier(tx, first);
      return { day, stage: await currentStage(tx, day), outcomes: await dayOutcomes(tx, day) };
    });
    // A previous tick may have lost its COMMIT reply or run out of time.
    const priorDay = plusDays(day, -1);
    const priorLost = outcomes.get(priorDay)?.status === "lost";
    if (i === 0 && priorLost && outcomes.get(plusDays(day, -2))?.status === "lost")
      console.error("analytics_consecutive_loss", priorDay);
    if (day > latest) break;
    const currentDay = outcomes.get(day);
    const stalled =
      (!currentDay || currentDay.status === "pending") &&
      (day < plusDays(today, -2) || (currentDay?.attempts ?? 0) >= 4);
    if (stalled) console.error("analytics_day_pending", day);
    const candidate = { day, first, epoch, generation, pin: ctx.id };
    let result: Stage | undefined;
    let ready = stage;
    try {
      if (!complete(stage, generation)) {
        const seal = await call((expires) => rpc.sealDay(day, generation, cutoff, expires));
        if (seal.status === "recovery_held") return await orphan();
        if (seal.status === "rpc_expired") throw new Retry();
        if (seal.status === "cold_do_unknown" && seal.reason === "generation_mismatch") {
          // A concurrent tick may have finished staging while sealDay ran.
          // Leave a completed day available for the normal settlement replay.
          await withBoundedAnalyticsTx(target, (tx) => confirmWipe(tx, candidate));
          console.error("generation_mismatch");
          return { pages, processed, skipped: "generation_mismatch" };
        }
        if (seal.status === "cold_do_unknown" && seal.reason === "not_ready") break;
        const saved = await locked(day, async (tx) => {
          const existing = await currentStage(tx, day, true);
          if (complete(existing, generation)) return existing;
          if (seal.status !== "sealed") {
            await clearStage(tx, day);
            const reason =
              seal.status === "already_flushed" ? "do_already_flushed" : "do_" + seal.reason;
            await tx.execute(sql`insert into analytics_days(day,status,do_acked,do_generation_id,last_error_code) values(${day},'lost',true,${generation},${reason})
 on conflict(day) do update set status='lost',do_acked=true,do_generation_id=excluded.do_generation_id,last_error_code=excluded.last_error_code where analytics_days.status='pending'`);
            return;
          }
          if (existing?.sealId === seal.sealId && existing.generationId === generation)
            return existing;
          if (existing) await clearStage(tx, day);
          const [created] = await tx
            .insert(stages)
            .values({
              day,
              generationId: generation,
              sealId: seal.sealId,
              expectedCounterRows: seal.expectedCounterRows,
              expectedHllRows: seal.expectedHllRows,
              expectedBreakdownRows: seal.expectedBreakdownRows,
              countersDone: seal.expectedCounterRows === 0,
              hllDone: seal.expectedHllRows === 0,
              cappedClasses: seal.cappedClasses,
              canarySlotsLo: BigInt(seal.canarySlotsLo),
              canarySlotsHi: BigInt(seal.canarySlotsHi),
              ingestSlotsLo: BigInt(seal.ingestSlotsLo),
              ingestSlotsHi: BigInt(seal.ingestSlotsHi),
              browserIngestSlotsLo: BigInt(seal.browserIngestSlotsLo),
              browserIngestSlotsHi: BigInt(seal.browserIngestSlotsHi),
            })
            .returning();
          return created;
        });
        if (!saved) {
          if (priorLost) console.error("analytics_consecutive_loss", day);
          processed++;
          continue;
        }
        let current: Stage = saved;
        while (!current.countersDone || !current.hllDone) {
          if (pages >= 20) return { pages, processed };
          const counters = !current.countersDone,
            kind = counters ? "counters" : "hll",
            prior = counters ? current.countersCursor : current.hllCursor;
          const page = await call(() => rpc.readPage(day, generation, current.sealId, kind, prior));
          if (page.status === "recovery_held") return await orphan();
          if (page.status !== "page") throw new Retry();
          current = await locked(day, async (tx) => {
            const cursor = counters ? stages.countersCursor : stages.hllCursor;
            const done = counters ? stages.countersDone : stages.hllDone;
            const update = counters
              ? { countersDone: page.cursor === null, countersCursor: page.cursor }
              : { hllDone: page.cursor === null, hllCursor: page.cursor };
            const next = (
              await tx
                .update(stages)
                .set({ ...update, updatedAt: new Date() })
                .where(
                  and(
                    eq(stages.day, day),
                    eq(stages.generationId, generation),
                    eq(stages.sealId, current.sealId),
                    eq(done, false),
                    sql`${cursor} is not distinct from ${prior}`,
                  ),
                )
                .returning()
            ).at(0);
            if (!next) throw new Retry();
            await stagePage(tx, day, next.sealId, kind, page.rows);
            return next;
          });
          pages++;
        }
        ready = current;
      }
      // Sealing may start at 00:05 UTC. The 23:45 probe can still report
      // through 00:15 inclusive, unless positive browser coverage settles it.
      // Use the database clock sampled before staging. Never wait under a lock.
      if (!ready) throw new Retry();
      const lastSlot = 1n << 47n;
      if (
        clockMs <= Date.parse(day) + 95 * slotMs + failureWindowMs &&
        ((ready.canarySlotsHi | ready.browserIngestSlotsHi) & lastSlot) === 0n
      )
        break;
      let breakdowns: StagedBreakdowns | undefined;
      if (ready.wipeConfirmed)
        breakdowns = { seal: ready.sealId, rows: null, reason: "generation_mismatch" };
      else if (ready.expectedBreakdownRows) {
        const seal = ready.sealId,
          rows: Row[] = [];
        let cursor: string | null = null;
        do {
          const prior: string | null = cursor;
          const page: Awaited<ReturnType<typeof rpc.readPage>> = await call(() =>
            rpc.readPage(day, generation, seal, "breakdowns", prior),
          );
          if (page.status === "recovery_held") return await orphan();
          if (page.status !== "page") {
            const status = await call((expires) => rpc.sealDay(day, generation, cutoff, expires));
            if (status.status === "recovery_held") return await orphan();
            if (
              status.status !== "cold_do_unknown" ||
              (status.reason !== "pruned_expired" && status.reason !== "generation_mismatch")
            )
              throw new Retry();
            if (status.reason === "generation_mismatch") {
              // Persist a confirmed wipe even at the tick cutoff or if a rival
              // owns promotion. The short transaction rechecks the full identity.
              const state = await withBoundedAnalyticsTx(target, (tx) =>
                confirmWipe(tx, candidate, seal),
              );
              if (state === "terminal") {
                console.error("generation_mismatch");
                return { pages, processed, skipped: "generation_mismatch" };
              }
            }
            breakdowns = { seal, rows: null, reason: status.reason };
            break;
          }
          rows.push(...page.rows);
          cursor = page.cursor;
          if (rows.length > 50000 || (cursor !== null && page.rows.length !== 5000))
            throw Error("breakdown_count_mismatch");
        } while (cursor !== null);
        breakdowns ??= { seal, rows };
      }
      check();
      const committed = await withBoundedPromotion(target, async (tx) => {
        const finalize = await prepareSettlement(tx, candidate, breakdowns);
        return async () => {
          const settled = await finalize();
          // Only a mismatch or a possible loss streak needs an extra lookup.
          const outcome = !settled || priorLost ? (await dayOutcomes(tx, day)).get(day) : undefined;
          return { settled, outcome };
        };
      });
      if (committed.outcome?.status === "lost" && priorLost)
        console.error("analytics_consecutive_loss", day);
      if (!stalled && committed.outcome?.status === "pending" && committed.outcome.attempts >= 4)
        console.error("analytics_day_pending", day);
      result = committed.settled;
      if (breakdowns?.reason === "generation_mismatch") {
        console.error("generation_mismatch");
        return {
          pages,
          processed: processed + Number(Boolean(result)),
          skipped: "generation_mismatch",
        };
      }
    } catch (error) {
      if (error instanceof Retry || error instanceof Deadline) throw error;
      console.error("analytics_rollup_failed", day);
      if (error instanceof Timeout || error instanceof CommitUnknown || Date.now() >= deadline)
        throw error;
      const attempts = await locked(day, async (tx) => {
        const [row] = (
          await tx.execute<{
            attempts: number;
          }>(sql`insert into analytics_days(day,status,attempts,last_error_code) values(${day},'pending',1,'rollup_error')
 on conflict(day) do update set attempts=least(32767,analytics_days.attempts+1),last_error_code=excluded.last_error_code where analytics_days.status='pending' returning attempts`)
        ).rows;
        return row.attempts;
      });
      if (!stalled && attempts >= 4) console.error("analytics_day_pending", day);
      throw error;
    }
    if (!result) break;
    processed++;
    await ack({ day, doGenerationId: generation, doSealId: result.sealId });
  }
  return { pages, processed };
}
