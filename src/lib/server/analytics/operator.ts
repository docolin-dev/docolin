import { isObjectIdHex } from "./identifiers";
import { z } from "zod";
import { sql, eq } from "drizzle-orm";
import { analyticsRecoveryOps as ledger } from "../db/schema/analytics";
import { bounded, withBoundedAnalyticsRead, withBoundedAnalyticsTx, type Tx } from "./db";
import { dayAt, plusDays, validDay } from "./accumulator/storage";
import { Failure, type Context } from "./types";
import { canonicalId, canSupersede, completionPlan, type RecoveryEvidence } from "./recovery";
import { clearStage, metadata, storeMeta, type Metadata } from "./metadata";

const id = z.string().refine(canonicalId);
const date = z.string().refine(validDay).optional();
const commands = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("activate"), startDay: date }),
  z.strictObject({ action: z.literal("resume_wipe_pause") }),
  z.strictObject({
    action: z.literal("begin_recovery"),
    opId: id,
    startDay: date,
    supersedeHeldOpId: id.optional(),
    expectedDoObjectIdHex: z.string().refine(isObjectIdHex).optional(),
  }),
  z.strictObject({ action: z.literal("reassert_hold"), opId: id }),
  z.strictObject({ action: z.literal("complete_recovery"), opId: id }),
]);
type Command = z.infer<typeof commands>;
type Entry = typeof ledger.$inferSelect;
export async function parse(req: Request): Promise<Command> {
  const result = commands.safeParse(await req.json().catch(() => null));
  if (!result.success) throw new Failure("invalid_command", 400);
  const c = result.data;
  if (c.action === "begin_recovery") {
    if (c.supersedeHeldOpId && c.expectedDoObjectIdHex) throw new Failure("invalid_command", 400);
    if (c.supersedeHeldOpId === c.opId) throw new Failure("hold_conflict");
  }
  return c;
}
function requirePin(actual: string, expected: string | undefined): void {
  if (actual !== expected) throw new Failure("do_instance_mismatch");
}
function active(meta: Metadata): boolean {
  if (meta.analytics_epoch && meta.analytics_do_object_id_hex) return true;
  if (
    [
      meta.analytics_epoch,
      meta.analytics_do_object_id_hex,
      meta.analytics_start_day,
      meta.analytics_recovery_hold,
    ].some((v) => v !== undefined)
  )
    throw new Failure("inconsistent_activation");
  return false;
}
function future(day?: string): string {
  const tomorrow = plusDays(dayAt(Date.now()), 1);
  if (day && day < tomorrow) throw new Failure("invalid_start_day", 400);
  return day ?? tomorrow;
}
async function lookup(tx: Tx, opId: string): Promise<Entry | undefined> {
  const row = (await tx.select().from(ledger).where(eq(ledger.opId, opId))).at(0);
  if (row?.status === "superseded") throw new Failure("op_superseded");
  return row;
}
function held(row: Entry | undefined, meta: Metadata, pin: string): asserts row is Entry {
  if (
    row?.status !== "held" ||
    row.opId !== meta.analytics_recovery_hold ||
    String(row.capturedEpoch) !== meta.analytics_epoch
  )
    throw new Failure("hold_conflict");
  requirePin(pin, row.doObjectIdHex);
  requirePin(pin, meta.analytics_do_object_id_hex);
}
function replay(row: Entry): Record<string, unknown> {
  return {
    status: "completed",
    opId: row.opId,
    generationId: row.generationId,
    startDay: row.startDay,
    appliedEpoch: row.appliedEpoch,
  };
}
function plan(meta: Metadata, row: Entry, saved?: string): string {
  if (
    saved &&
    meta.analytics_generation_start_day &&
    validDay(meta.analytics_generation_start_day) &&
    saved < meta.analytics_generation_start_day
  )
    throw new Failure("invalid_start_day");
  const release = completionPlan(
    row.startDay,
    {
      enabled: meta.breakdowns_publish_enabled ?? null,
      start: meta.breakdowns_start_day ?? null,
      analyticsStart: meta.analytics_start_day ?? null,
      generationStart: meta.analytics_generation_start_day ?? null,
    },
    true,
    saved,
  );
  if (release.status !== "ready") throw new Failure(release.status);
  return release.minimumStartDay;
}
function rpcError(code: string): never {
  throw new Failure(code, code === "rpc_expired" ? 503 : 409);
}

export async function operate(
  { target, id: pin, rpc, started }: Context,
  command: Command,
): Promise<Record<string, unknown>> {
  const deadline = started + 15000;
  function locked<T>(work: (tx: Tx, meta: Metadata) => Promise<T>): Promise<T> {
    if (Date.now() >= deadline) throw new Failure("operator_deadline_exceeded", 503);
    return withBoundedAnalyticsTx(target, async (tx) => work(tx, await metadata(tx)), "operator");
  }
  async function status(): ReturnType<typeof rpc.getStatus> {
    const live = await bounded(deadline, () => rpc.getStatus());
    requirePin(pin, live.doObjectIdHex);
    return live;
  }
  if (command.action === "activate" || command.action === "resume_wipe_pause") {
    return locked(async (tx, meta) => {
      if (meta.analytics_recovery_hold) throw new Failure("recovery_held");
      if (command.action === "resume_wipe_pause" && meta.analytics_wipe_paused !== "true")
        return { status: "already_resumed" };
      const live = await status();
      if (live.doEnvFenceOpId || live.recoveryHoldOpId) throw new Failure("recovery_held");
      if (!live.generationId) throw new Failure("generation_mismatch");
      if (command.action === "resume_wipe_pause" || meta.analytics_start_day) {
        requirePin(pin, meta.analytics_do_object_id_hex);
        if (meta.analytics_do_generation_id !== live.generationId || !live.ingestStartDay)
          throw new Failure("generation_mismatch");
        if (
          meta.breakdowns_publish_enabled !== "true" ||
          !meta.breakdowns_start_day ||
          !validDay(meta.breakdowns_start_day) ||
          !meta.analytics_start_day ||
          meta.breakdowns_start_day < meta.analytics_start_day ||
          meta.breakdowns_start_day > live.ingestStartDay ||
          meta.analytics_generation_start_day !== live.ingestStartDay
        )
          throw new Failure("breakdowns_config_mismatch");
        if (command.action === "activate")
          return {
            status: "already_active",
            startDay: meta.analytics_start_day,
            generationId: live.generationId,
          };
        await tx.execute(sql`delete from meta where key='analytics_wipe_paused'`);
        return { status: "resumed" };
      }
      if (meta.breakdowns_publish_enabled !== undefined || meta.breakdowns_start_day !== undefined)
        throw new Failure("breakdowns_config_mismatch");
      if (active(meta)) throw new Failure("inconsistent_activation");
      const generation = live.generationId;
      // A prior DO activation can survive a rolled-back Neon transaction.
      // Only a fresh activation needs a future day.
      if (live.ingestStartDay && command.startDay && command.startDay !== live.ingestStartDay)
        throw new Failure("start_day_conflict");
      const day = live.ingestStartDay ?? future(command.startDay);
      const res = await bounded(deadline, () => rpc.activate(day, generation, deadline));
      if (res.status !== "activated") rpcError(res.status);
      await storeMeta(tx, {
        analytics_start_day: res.ingestStartDay,
        breakdowns_start_day: res.ingestStartDay,
        breakdowns_publish_enabled: "true",
        analytics_generation_start_day: res.ingestStartDay,
        analytics_generation_activated_at: res.initializedAt,
        analytics_do_generation_id: res.generationId,
        analytics_do_object_id_hex: pin,
        analytics_epoch: "1",
        pango_history_enabled: "true",
      });
      return res;
    });
  }
  const { opId } = command;
  if (command.action === "begin_recovery") {
    const { supersedeHeldOpId: old, expectedDoObjectIdHex: expected } = command;
    let evidence: RecoveryEvidence | undefined,
      bootstrap = false;
    if (expected || old) {
      const inspect = await withBoundedAnalyticsRead(target, async (tx) => {
        const meta = await metadata(tx);
        if (expected) requirePin(pin, expected);
        if (!active(meta)) {
          if (!expected) throw new Failure("not_activated");
          return "bootstrap";
        }
        requirePin(pin, meta.analytics_do_object_id_hex);
        if (!old || (await lookup(tx, opId))) return "skip";
        held(await lookup(tx, old), meta, pin);
        return "supersede";
      });
      if (inspect === "bootstrap") {
        const live = await status();
        if (
          live.doEnvFenceOpId !== opId ||
          (live.recoveryHoldOpId !== null && live.recoveryHoldOpId !== opId)
        )
          throw new Failure("hold_conflict");
        bootstrap = true;
      } else if (inspect === "supersede" && old) {
        const result = await bounded(deadline, () => rpc.getRecoveryOp(old));
        requirePin(pin, result.doObjectIdHex);
        evidence = result;
      }
    }
    const row = await locked(async (tx, meta) => {
      const initialized = active(meta);
      if (!initialized) {
        if (!expected) throw new Failure("not_activated");
        if (!bootstrap) throw new Failure("retry_required", 503);
        requirePin(pin, expected);
        await storeMeta(tx, { analytics_epoch: "1", analytics_do_object_id_hex: pin });
      } else {
        requirePin(pin, meta.analytics_do_object_id_hex);
        const prior = await lookup(tx, opId);
        if (prior) {
          if (prior.status === "completed") return prior;
          held(prior, meta, pin);
          if (command.startDay !== undefined && command.startDay !== prior.startDay)
            throw new Failure("start_day_conflict");
          if (old) {
            const previous = (await tx.select().from(ledger).where(eq(ledger.opId, old))).at(0);
            if (previous?.status !== "superseded") throw new Failure("hold_conflict");
          }
          return prior;
        }
        if (old) {
          held(await lookup(tx, old), meta, pin);
          if (!evidence) throw new Failure("retry_required", 503);
          if (!canSupersede(old, opId, evidence)) throw new Failure("hold_conflict");
          await tx.update(ledger).set({ status: "superseded" }).where(eq(ledger.opId, old));
        } else if (meta.analytics_recovery_hold) throw new Failure("hold_conflict");
      }
      const [inserted] = await tx
        .insert(ledger)
        .values({
          opId,
          startDay: future(command.startDay),
          capturedEpoch: Number(meta.analytics_epoch ?? 1),
          status: "held",
          doObjectIdHex: pin,
        })
        .returning();
      await storeMeta(tx, { analytics_recovery_hold: opId });
      await clearStage(tx);
      return inserted;
    });
    if (row.status === "completed") return replay(row);
    let doHoldStatus = "rpc_expired";
    if (Date.now() < deadline)
      try {
        const live = await status();
        doHoldStatus = (
          await bounded(deadline, () =>
            rpc.setRecoveryHold({
              opId,
              expectedGenerationId: live.generationId,
              expectedCurrentHoldOpId: null,
              rpcExpiresAtMs: deadline,
            }),
          )
        ).status;
      } catch {
        doHoldStatus = "unreachable";
      }
    return { status: "held", opId, startDay: row.startDay, doHoldStatus };
  }
  if (command.action === "reassert_hold") {
    // Verify the pin before observing the DO. Recheck ownership after the
    // observation so a stale caller cannot adopt a successor's hold as its CAS.
    await withBoundedAnalyticsRead(target, async (tx) => {
      held(await lookup(tx, opId), await metadata(tx), pin);
    });
    const live = await status();
    await locked(async (tx, meta) => {
      held(await lookup(tx, opId), meta, pin);
    });
    const result = await bounded(deadline, () =>
      rpc.setRecoveryHold({
        opId,
        expectedGenerationId: live.generationId,
        expectedCurrentHoldOpId: live.recoveryHoldOpId,
        rpcExpiresAtMs: deadline,
      }),
    );
    if (result.status !== "held" && result.status !== "already_completed") rpcError(result.status);
    return { ...result };
  }
  const initial = await withBoundedAnalyticsRead(target, (tx) => readCompletion(tx, opId, pin));
  if (initial.done) return replay(initial.done);
  const result = await bounded(deadline, () =>
    rpc.completeRecovery(opId, initial.minimum, deadline),
  );
  if (result.status !== "completed") rpcError(result.status);
  return locked((tx, meta) => applyCompletion(tx, meta, opId, pin, result));
}

export async function readCompletion(
  tx: Tx,
  opId: string,
  pin: string,
): Promise<{ done: Entry; minimum?: never } | { done?: never; minimum: string }> {
  const row = await lookup(tx, opId);
  if (row?.status === "completed") return { done: row } as const;
  const meta = await metadata(tx);
  held(row, meta, pin);
  return { minimum: plan(meta, row) } as const;
}

type Completed = Extract<
  Awaited<ReturnType<Context["rpc"]["completeRecovery"]>>,
  { status: "completed" }
>;
/** Caller owns the frontier lock and has refreshed metadata after acquiring it. */
export async function applyCompletion(
  tx: Tx,
  meta: Metadata,
  opId: string,
  pin: string,
  result: Completed,
): Promise<Record<string, unknown>> {
  if (result.opId !== opId) throw new Failure("hold_conflict");
  const entry = await lookup(tx, opId);
  if (entry?.status === "completed") return replay(entry);
  held(entry, meta, pin);
  const { ingestStartDay: start, generationId, completedAt } = result;
  plan(meta, entry, start);
  const epoch = entry.capturedEpoch + 1;
  const lower = meta.analytics_start_day ?? start;
  await tx.execute(sql`insert into analytics_days(day,status,do_acked,last_error_code)
 select ${lower}::date+i,'lost',true,'operator_recovery_fence' from generate_series(0,${start}::date-${lower}::date-1) i
 on conflict(day) do update set status='lost', do_acked=true,last_error_code='operator_recovery_fence',updated_at=now() where analytics_days.status='pending'`);
  await clearStage(tx);
  await storeMeta(tx, {
    analytics_do_generation_id: generationId,
    analytics_start_day: lower,
    breakdowns_start_day: meta.breakdowns_start_day ?? start,
    breakdowns_publish_enabled: "true",
    analytics_generation_start_day: start,
    analytics_generation_activated_at: completedAt,
    pango_history_enabled: "true",
    analytics_epoch: String(epoch),
  });
  await tx.execute(
    sql`delete from meta where key in ('analytics_recovery_hold','analytics_wipe_paused')`,
  );
  const [row] = await tx
    .update(ledger)
    .set({
      startDay: start,
      appliedEpoch: epoch,
      status: "completed",
      generationId,
      completedAt: new Date(completedAt),
    })
    .where(eq(ledger.opId, opId))
    .returning();
  return replay(row);
}
