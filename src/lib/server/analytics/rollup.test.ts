import { afterEach, expect, jest, mock, spyOn, test, type Mock } from "bun:test";
import type { RequestEvent } from "@sveltejs/kit";
import { PgDialect } from "drizzle-orm/pg-core";
import { DrizzleQueryError, type SQL } from "drizzle-orm";
import type { Seal } from "./accumulator/core";
import { analyticsDays } from "../db/schema/analytics";
import { plusDays } from "./accumulator/storage";
import * as db from "./db";
import * as targets from "./db-target";
import * as settle from "./settle";
import { probe } from "../../../../workers/cron/canary";
import { parseRollup, rollup, Retry } from "./rollup";
import type { Context, Rpc } from "./types";

const today = "2026-06-10";
const yesterday = plusDays(today, -1);
const previous = plusDays(today, -2);
const old = plusDays(today, -3);
const stage = { generationId: "g", sealId: "s", countersDone: true, hllDone: true } as settle.Stage;
const restore: (() => void)[] = [];
afterEach(() => {
  for (const undo of restore.splice(0)) undo();
  jest.useRealTimers();
});

// Let bounded install its timer, then fire it without settling the RPC.
function hung(): Promise<never> {
  queueMicrotask(() => {
    jest.advanceTimersToNextTimer();
  });
  return new Promise<never>(() => undefined);
}

type Terminal = Pick<
  typeof analyticsDays.$inferSelect,
  "day" | "doGenerationId" | "doSealId" | "doAcked" | "ackAttempts"
>;
function terminal(day: string, doGenerationId = "g"): Terminal {
  return { day, doGenerationId, doSealId: "s", doAcked: false, ackAttempts: 0 };
}

// Exercise rollup with transaction callbacks running against in-memory responses.
// Restore each spy locally so other analytics suites keep the original exports.
function fixture(day = yesterday): {
  state: {
    now: number;
    clockMs?: number;
    day: string;
    stage: settle.Stage | undefined;
    finish: () => settle.Stage | undefined;
    promotionBusy?: boolean;
    failRetention?: boolean;
    timeoutRead?: number;
    afterWrite?: () => void;
  };
  queue: Terminal[];
  days: Map<string, { status: string; attempts: number }>;
  meta: Record<string, string>;
  events: string[];
  rpc: Partial<Rpc>;
  logs: Mock<typeof console.error>;
  post: (scheduledStartedAtMs?: number) => Promise<{ status: number; body: unknown }>;
  run: (input?: Parameters<typeof rollup>[1]) => ReturnType<typeof rollup>;
  error: () => Promise<unknown>;
} {
  jest.useFakeTimers();
  const meta: Record<string, string> = {
    analytics_start_day: old,
    analytics_do_object_id_hex: "id",
    analytics_epoch: "epoch",
    analytics_do_generation_id: "g",
    analytics_maintenance_day: today,
  };
  const events: string[] = [];
  const queue: Terminal[] = [];
  const days = new Map<string, { status: string; attempts: number }>();
  const state: ReturnType<typeof fixture>["state"] = {
    get now() {
      return Date.now();
    },
    set now(value) {
      jest.setSystemTime(value);
    },
    day,
    stage,
    finish: () => {
      days.set(state.day, { status: "settled", attempts: 0 });
      state.day = plusDays(state.day, 1);
      return stage;
    },
  };
  const rpc: Partial<Rpc> = {
    ackFlushedDay: () => Promise.resolve({ status: "acked" }),
    pruneExpiredDays: (cutoff) => {
      events.push("prune");
      return Promise.resolve({ status: "pruned", prunedThroughDay: cutoff, databaseSizeBytes: 0 });
    },
    updateCapacityCaps: () => {
      events.push("caps");
      return Promise.resolve({ status: "updated" });
    },
    sealDay: () => Promise.resolve({ status: "cold_do_unknown", reason: "pruned_expired" }),
  };
  const target = {
    verifiedDatabaseUrl: "postgresql://test@offline.invalid/test",
    canonicalEndpointHost: "offline.invalid",
    databaseName: "test",
    effectivePort: "5432",
    targetId: "test",
    objectId: "id",
    activeGeneration: "g",
    generationStartDay: old,
  } as const;
  const ctx: Context = { rpc: rpc as Rpc, target, started: state.now, id: "id", pin: "id" };
  const dialect = new PgDialect();
  const tx = {
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: SQL) => {
          if (dialect.sqlToQuery(condition).sql.includes("retained_coverage")) return [];
          if (table === analyticsDays)
            return {
              orderBy: () => ({
                limit: (n: number) => queue.filter((r) => !r.doAcked).slice(0, n),
              }),
            };
          const rows = state.stage ? [state.stage] : [];
          return Object.assign(rows, { for: () => rows });
        },
      }),
    }),
    update: () => ({
      set: (values: Partial<settle.Stage>) => ({
        where: () => ({ returning: () => [{ ...state.stage, ...values }] }),
      }),
    }),
    execute: (query: SQL) => {
      const { sql, params } = dialect.sqlToQuery(query);
      if (sql.startsWith("select key,value"))
        return { rows: Object.entries(meta).map(([key, value]) => ({ key, value })) };
      if (sql.startsWith("with t as"))
        return {
          rows: [
            { today, latest: yesterday, clockMs: state.clockMs ?? Date.parse(today) + 8640000 },
          ],
        };
      if (sql.startsWith("select") && sql.includes("generate_series"))
        return { rows: [{ day: state.day }] };
      if (sql.startsWith("with eligible"))
        return { rows: [{ day: today, docos: 2, projects: 1, versions: 3 }] };
      if (state.failRetention && sql.startsWith("delete from analytics_counters_daily"))
        throw new DrizzleQueryError(sql, [], Error("private detail"));
      if (sql.startsWith("insert into analytics_canary_failures"))
        events.push("failure:" + String(params[3]));
      else if (sql.startsWith("update analytics_flush_progress set wipe_confirmed")) {
        if (!state.stage) return { rows: [] };
        state.stage = { ...state.stage, wipeConfirmed: true };
        return { rows: [{ day: state.day }] };
      } else if (sql.startsWith("delete from")) events.push(sql.split(" ")[2]);
      else if (sql.startsWith("insert into meta"))
        Object.assign(meta, JSON.parse(String(params[0])) as Record<string, string>);
      else if (sql.startsWith("update analytics_days set do_acked=true")) {
        const [day, generation, seal] = params;
        const winner = queue.find(
          (r) =>
            r.day === day &&
            r.doGenerationId === generation &&
            (seal === undefined ? r.doSealId !== null : r.doSealId === seal),
        );
        if (!winner) return { rows: [] };
        winner.doAcked = true;
        return { rows: [{ day }] };
      } else if (sql.startsWith("update analytics_days")) {
        const [acked, increment, day, generation, seal] = params;
        events.push(`ack:${String(day)}:${String(acked)}`);
        const row = queue.find(
          (r) =>
            !r.doAcked && r.day === day && r.doGenerationId === generation && r.doSealId === seal,
        );
        if (row) {
          row.doAcked = Boolean(acked);
          row.ackAttempts = Math.min(32767, row.ackAttempts + Number(increment));
          if (sql.includes("returning ack_attempts"))
            return { rows: [{ ack_attempts: row.ackAttempts }] };
        }
      } else if (sql.includes("'rollup_error'")) {
        events.push("pending");
        const attempts = (days.get(state.day)?.attempts ?? 0) + 1;
        days.set(state.day, { status: "pending", attempts });
        return { rows: [{ attempts }] };
      } else if (sql.includes("'lost',true")) {
        days.set(state.day, { status: "lost", attempts: 0 });
        state.day = plusDays(state.day, 1);
      } else if (sql.includes("from analytics_days")) {
        return { rows: [...days].map(([day, row]) => ({ day, ...row })) };
      } else if (!sql.includes("removed_counters")) throw Error("Unexpected query: " + sql);
      return { rows: [] };
    },
  } as unknown as db.Tx;
  const logs = spyOn(console, "error").mockImplementation(() => undefined);
  let reads = 0;
  const read = spyOn(db, "withBoundedAnalyticsRead").mockImplementation((t, fn) => {
    expect(t).toEqual(target);
    if (++reads === state.timeoutRead) return db.bounded(Date.now() + 7000, hung);
    return fn(tx);
  });
  const write = spyOn(db, "withBoundedAnalyticsTx").mockImplementation(async (t, fn, mode) => {
    expect(t).toEqual(target);
    events.push(mode ?? "write");
    const result = await fn(tx);
    if (mode !== "pango") state.afterWrite?.();
    return result;
  });
  const prepare = spyOn(settle, "prepareSettlement").mockImplementation(() =>
    Promise.resolve(() => Promise.resolve(state.finish())),
  );
  const promote = spyOn(db, "withBoundedPromotion").mockImplementation(async (t, fn) => {
    expect(t).toEqual(target);
    events.push("promotion");
    if (state.promotionBusy) throw new Retry();
    const result = await (await fn(tx))();
    state.afterWrite?.();
    return result;
  });
  for (const spy of [logs, read, write, prepare, promote])
    restore.push(() => {
      spy.mockRestore();
    });
  const run: ReturnType<typeof fixture>["run"] = (input = { manual: true }) =>
    rollup({ ...ctx, started: state.now }, input);
  const error = (): Promise<unknown> => run().catch((cause: unknown) => cause);
  const post: ReturnType<typeof fixture>["post"] = async (scheduledStartedAtMs = state.now) => {
    reads = 0;
    const env = {
      CANONICAL_ANALYTICS_ORIGIN: "https://app.invalid",
      CRON_SECRET: "test-only",
      ANALYTICS_DO_INSTANCE: "test",
      ANALYTICS_DB_TARGET_ID: target.targetId,
      DATABASE_URL: target.verifiedDatabaseUrl,
    };
    void mock.module("$env/dynamic/private", () => ({ env }));
    const verify = spyOn(targets, "assertAnalyticsDbTarget").mockResolvedValue(target);
    try {
      const { POST } = await import("../../../routes/api/cron/rollup-stats/+server");
      const response = await POST({
        request: new Request("https://app.invalid/api/cron/rollup-stats", {
          method: "POST",
          headers: { authorization: "Bearer test-only" },
          body: JSON.stringify({ scheduledStartedAtMs }),
        }),
        platform: { env: { ANALYTICS_ACCUMULATOR: { idFromName: () => "id", get: () => rpc } } },
      } as unknown as RequestEvent);
      expect(verify).toHaveBeenCalledTimes(1);
      return { status: response.status, body: await response.json() };
    } finally {
      verify.mockRestore();
      void mock.module("$env/dynamic/private", () => ({ env: {} }));
    }
  };
  return { state, queue, days, events, meta, rpc, logs, post, run, error };
}

for (const [index, name] of ["metadata", "queue", "frontier"].entries()) {
  test(`rollup POST reports repeated early ${name} read timeouts as retryable`, async () => {
    const f = fixture();
    f.state.timeoutRead = index + 1;
    const start = f.state.now;
    const responses = [await f.post(), await f.post()];
    expect(f.state.now - start).toBe(14000);
    expect(f.events).toEqual(
      index === 2 ? ["pango", "prune", "pango", "prune"] : ["pango", "pango"],
    );
    const failure = { status: 503, body: { code: "rpc_timeout", retryable: true } };
    expect(responses).toEqual([failure, failure]);
  });
}

test("rollup POST keeps expired schedules and Retry as successful skips", async () => {
  const f = fixture();
  expect(await f.post(f.state.now - 20000)).toEqual({
    status: 200,
    body: { skipped: "deadline_exceeded" },
  });
  expect(f.events).toEqual([]);
  f.queue.push(terminal(previous));
  f.rpc.ackFlushedDay = () => Promise.resolve({ status: "rpc_expired" });
  expect(await f.post()).toEqual({ status: 200, body: { skipped: "retry" } });
  expect(f.events).toEqual(["pango"]);
});

test("a slow post-commit ack stays unconfirmed until already_acked without a failure alert", async () => {
  const f = fixture(previous);
  const start = f.state.now;
  const finish = f.state.finish;
  f.state.finish = () => {
    if (f.state.day === previous) f.state.now += 17000;
    return finish();
  };
  let flushed = false;
  f.rpc.ackFlushedDay = (day) => {
    if (day !== previous) return Promise.resolve({ status: "acked" });
    if (flushed) return Promise.resolve({ status: "already_acked" });
    f.queue.push(terminal(day));
    queueMicrotask(() => {
      jest.advanceTimersToNextTimer();
    });
    return new Promise((resolve) => {
      setTimeout(() => {
        flushed = true;
        resolve({ status: "acked" });
      }, 1300);
    });
  };
  expect(await f.run()).toEqual({ pages: 0, processed: 2 });
  expect(f.state.now - start).toBe(17750);
  expect(flushed).toBeFalse();
  jest.advanceTimersByTime(550);
  expect(flushed).toBeTrue();
  expect(f.queue[0]).toMatchObject({ doAcked: false, ackAttempts: 1 });
  await f.run();
  expect(f.queue[0]).toMatchObject({ doAcked: true, ackAttempts: 1 });
  expect(f.logs).not.toHaveBeenCalled();
});

test("a hung ack on consecutive ticks alerts and yields to a healthy ack and settlement", async () => {
  const f = fixture();
  f.queue.push(terminal(old), terminal(previous));
  f.rpc.ackFlushedDay = (day) => (day === old ? hung() : Promise.resolve({ status: "acked" }));
  const first = await f.error();
  expect(f.logs).not.toHaveBeenCalled();
  const results = [first, await f.error()];
  expect(f.logs.mock.calls).toEqual([["do_ack_failed", "timeout"]]);
  expect(results).toEqual([
    { pages: 0, processed: 1 },
    { pages: 0, processed: 0 },
  ]);
  expect(f.queue[0]).toMatchObject({ doAcked: false, ackAttempts: 2 });
  expect(f.queue[1].doAcked).toBeTrue();
  expect(f.events.filter((event) => event === "prune")).toHaveLength(2);
});

test("a concurrent acknowledgement prevents a stale repeat timeout alert", async () => {
  const f = fixture(today);
  const row = { ...terminal(previous), ackAttempts: 1 };
  f.queue.push(row);
  f.rpc.ackFlushedDay = () => {
    row.doAcked = true;
    return hung();
  };
  await f.run();
  expect(row).toMatchObject({ doAcked: true, ackAttempts: 1 });
  expect(f.logs).not.toHaveBeenCalled();
});

test("an uncertain ack attempt commit stops the tick before reporting a repeat", async () => {
  const f = fixture();
  f.queue.push({ ...terminal(previous), ackAttempts: 1 });
  f.rpc.ackFlushedDay = hung;
  f.state.afterWrite = () => {
    throw new db.CommitUnknown();
  };
  expect(await f.post()).toEqual({ status: 503, body: { code: "unavailable", retryable: true } });
  expect(f.events).toEqual(["pango", "write", `ack:${previous}:false`]);
  expect(f.logs).not.toHaveBeenCalled();
});

test("an ack rejecting with its own Timeout fails the POST immediately", async () => {
  const f = fixture();
  f.queue.push(terminal(previous));
  f.rpc.ackFlushedDay = () => Promise.reject(new db.Timeout());
  expect(await f.post()).toEqual({ status: 503, body: { code: "rpc_timeout", retryable: true } });
  expect(f.events).toEqual(["pango"]);
  expect(f.queue[0]).toMatchObject({ doAcked: false, ackAttempts: 0 });
});

test("a local timeout after a rejected ack alerts on the second failure", async () => {
  const f = fixture(today);
  f.queue.push(terminal(previous));
  f.rpc.ackFlushedDay = () => Promise.reject(Error("private detail"));
  await f.run();
  expect(f.logs.mock.calls).toEqual([["do_ack_failed"]]);
  f.rpc.ackFlushedDay = hung;
  await f.run();
  expect(f.logs.mock.calls).toEqual([["do_ack_failed"], ["do_ack_failed", "timeout"]]);
  expect(f.queue[0]).toMatchObject({ doAcked: false, ackAttempts: 2 });
});

test("a hung cap refresh alerts and stays due across two ticks that promote days", async () => {
  const f = fixture(old);
  f.meta.analytics_maintenance_day = yesterday;
  f.rpc.updateCapacityCaps = hung;
  const results = [await f.error(), await f.error()];
  expect(f.logs.mock.calls.filter(([code]) => code === "do_caps_failed")).toEqual([
    ["do_caps_failed", "timeout"],
    ["do_caps_failed", "timeout"],
  ]);
  expect(results).toEqual([
    { pages: 0, processed: 2 },
    { pages: 0, processed: 1 },
  ]);
  expect(f.meta.analytics_maintenance_day).toBe(yesterday);
});

test("queued acks, caps and post-commit acks share a bounded wait", async () => {
  const f = fixture(previous);
  const start = f.state.now;
  f.meta.analytics_maintenance_day = yesterday;
  for (let i = 0; i < 5; i++) f.queue.push(terminal(plusDays(old, -i)));
  const expiries: number[] = [];
  f.rpc.ackFlushedDay = (_day, _generation, _seal, expires) => {
    expiries.push(expires - f.state.now);
    return hung();
  };
  f.rpc.updateCapacityCaps = (_docos, _projects, _versions, expires) => {
    expiries.push(expires - f.state.now);
    return hung();
  };
  const result = await f.error();
  expect(f.state.now - start).toBeLessThanOrEqual(4000);
  expect(expiries).toEqual(Array<number>(8).fill(15000));
  expect(f.logs).not.toHaveBeenCalledWith("do_ack_failed", "timeout");
  expect(f.logs).toHaveBeenCalledWith("do_caps_failed", "timeout");
  expect(f.queue.every((row) => !row.doAcked && row.ackAttempts === 1)).toBeTrue();
  expect(result).toEqual({ pages: 0, processed: 2 });
});

test("a delayed ack timer alerts but cannot start bookkeeping at the outer cutoff", async () => {
  const f = fixture();
  f.queue.push(terminal(previous));
  f.rpc.ackFlushedDay = () => {
    // Move the wall clock past the cutoff before dispatching the timer.
    queueMicrotask(() => {
      f.state.now += 20000;
    });
    return hung();
  };
  expect(await f.error()).toBeInstanceOf(db.Timeout);
  expect(f.logs).toHaveBeenCalledWith("do_ack_failed", "timeout");
  expect(f.queue[0].ackAttempts).toBe(0);
  expect(f.events).toEqual(["pango"]);
});

test("a hold committed during a hung ack blocks its attempt update and further work", async () => {
  const f = fixture();
  f.queue.push(terminal(previous));
  f.rpc.ackFlushedDay = () => {
    f.meta.analytics_recovery_hold = "hold";
    return hung();
  };
  expect(await f.error()).toBeInstanceOf(Retry);
  expect(f.queue[0].ackAttempts).toBe(0);
  expect(f.events).toEqual(["pango", "write"]);
});

test("a staging page cut off by the tick timer stays quiet after a saved page", async () => {
  const f = fixture();
  const start = f.state.now;
  f.state.stage = { ...stage, countersDone: false, countersCursor: null };
  f.rpc.sealDay = () => Promise.resolve({ status: "sealed", sealId: "s" } as Seal);
  f.rpc.readPage = (_day, _generation, _seal, _kind, prior) =>
    prior === null ? Promise.resolve({ status: "page", cursor: "next", rows: [] }) : hung();
  expect(await f.post()).toEqual({ status: 200, body: { skipped: "deadline_exceeded" } });
  expect(f.state.now - start).toBe(20000);
  expect(f.logs).not.toHaveBeenCalled();
  expect(f.events).toEqual(["pango", "prune", "write", "write"]);
  expect(f.days.size).toBe(0);
});

test("a staging RPC rejecting with its own timeout at the cutoff still alerts", async () => {
  const f = fixture();
  f.state.stage = undefined;
  const error = new db.Timeout();
  f.rpc.sealDay = () => {
    f.state.now += 20000;
    return Promise.reject(error);
  };
  expect(await f.error()).toBe(error);
  expect(f.logs).toHaveBeenCalledWith("analytics_rollup_failed", yesterday);
  expect(f.events).toEqual(["pango", "prune"]);
});

test("a staging transaction timeout still alerts without retry bookkeeping", async () => {
  const f = fixture();
  f.state.stage = { ...stage, countersDone: false };
  f.rpc.sealDay = () => Promise.resolve({ status: "sealed", sealId: "s" } as Seal);
  f.state.afterWrite = () => {
    throw new db.Timeout();
  };
  expect(await f.error()).toBeInstanceOf(db.Timeout);
  expect(f.logs).toHaveBeenCalledWith("analytics_rollup_failed", yesterday);
  expect(f.events).toEqual(["pango", "prune", "write"]);
});

test("repeated rejected acks yield to later acks, pruning and settlement", async () => {
  const f = fixture();
  f.queue.push(terminal(old), terminal(previous));
  f.rpc.ackFlushedDay = (day) =>
    day === old ? Promise.reject(Error("private detail")) : Promise.resolve({ status: "acked" });
  expect(await f.run()).toEqual({ pages: 0, processed: 1 });
  await f.run();
  expect(f.queue[0]).toMatchObject({ doAcked: false, ackAttempts: 2 });
  expect(f.queue[1].doAcked).toBeTrue();
  expect(f.events[0]).toBe("pango");
  expect(f.events).toContain("prune");
  expect(f.events).toContain("promotion");
  expect(JSON.stringify(f.logs.mock.calls)).not.toContain("private detail");
});

test("lost post-commit ack reply leaves a retryable tuple and permits the second day", async () => {
  const f = fixture(previous);
  let deleted = false;
  f.rpc.ackFlushedDay = (day) => {
    if (day !== previous) return Promise.resolve({ status: "acked" });
    if (deleted) return Promise.resolve({ status: "already_acked" });
    deleted = true;
    f.queue.push(terminal(day));
    return Promise.reject(Error("reply lost"));
  };
  expect(await f.run()).toEqual({ pages: 0, processed: 2 });
  expect(f.queue[0].ackAttempts).toBe(1);
  await f.run();
  expect(f.queue[0].doAcked).toBeTrue();
  expect(f.events).not.toContain("pending");
});

test("ack success requires a positive status or an obsolete generation", async () => {
  const f = fixture(today);
  f.queue.push(terminal(old), terminal(previous, "old"), terminal(yesterday));
  f.rpc.ackFlushedDay = (day) =>
    Promise.resolve({ status: day === yesterday ? "safely_pruned" : "wrong_generation" });
  await f.run();
  expect(f.queue.map((r) => [r.doAcked, r.ackAttempts])).toEqual([
    [false, 1],
    [true, 0],
    [true, 0],
  ]);
});

test("unexpected ack data never reaches the log or marks a day acknowledged", async () => {
  const f = fixture(today);
  f.queue.push(terminal(previous));
  f.rpc.ackFlushedDay = () => Promise.resolve({ status: "private detail" } as never);
  await f.run();
  expect(f.queue[0]).toMatchObject({ doAcked: false, ackAttempts: 1 });
  expect(f.logs).toHaveBeenCalledWith("do_ack_failed");
  expect(JSON.stringify(f.logs.mock.calls)).not.toContain("private detail");
});

test("a held ack exits before bookkeeping, maintenance or prune", async () => {
  const f = fixture();
  f.meta.analytics_maintenance_day = yesterday;
  f.queue.push(terminal(previous));
  f.rpc.ackFlushedDay = () =>
    Promise.resolve({ status: "recovery_held", holdOpId: "hold", generationId: "g" });
  expect(await f.error()).toBeInstanceOf(Retry);
  expect(f.events).toEqual(["pango"]);
  expect(f.logs).toHaveBeenCalledWith("do_hold_orphaned");
});

test("a new epoch prevents writing a failed ack", async () => {
  const f = fixture();
  f.queue.push(terminal(previous));
  f.rpc.ackFlushedDay = () => {
    f.meta.analytics_epoch = "changed";
    return Promise.reject(Error("offline"));
  };
  expect(await f.error()).toBeInstanceOf(Retry);
  expect(f.queue[0].ackAttempts).toBe(0);
  expect(f.events).not.toContain("prune");
});

test("an ack failure at the deadline cannot start bookkeeping", async () => {
  const f = fixture();
  f.queue.push(terminal(previous));
  f.rpc.ackFlushedDay = () => {
    f.state.now += 20000;
    return Promise.reject(Error("late"));
  };
  expect(await f.error()).toBeInstanceOf(db.Timeout);
  expect(f.events).toEqual(["pango"]);
});

test("an expired ack stops before the next row and does not count an attempt", async () => {
  const f = fixture();
  f.queue.push(terminal(previous), terminal(yesterday));
  f.rpc.ackFlushedDay = () => Promise.resolve({ status: "rpc_expired" });
  expect(await f.error()).toBeInstanceOf(Retry);
  expect(f.events).toEqual(["pango"]);
  expect(f.logs).not.toHaveBeenCalled();
});

test("maintenance still runs when a stage fills the entire 20-page budget", async () => {
  const f = fixture();
  f.meta.analytics_maintenance_day = yesterday;
  f.state.stage = { ...stage, countersDone: false, countersCursor: null };
  f.rpc.sealDay = () => Promise.resolve({ status: "sealed", sealId: "s" } as Seal);
  let pages = 0;
  f.rpc.readPage = () => Promise.resolve({ status: "page", cursor: String(++pages), rows: [] });
  expect(await f.run()).toEqual({ pages: 20, processed: 0 });
  expect(pages).toBe(20);
  expect(f.events).toContain("caps");
  expect(f.events).not.toContain("promotion");
});

test("daily retention and caps run once despite consecutive promotion failures", async () => {
  const f = fixture();
  f.meta.analytics_maintenance_day = yesterday;
  f.state.finish = () => {
    throw Error("stalled");
  };
  for (let i = 0; i < 2; i++) expect(await f.error()).toEqual(Error("stalled"));
  expect(f.events.filter((e) => e.startsWith("analytics_") || e === "caps")).toEqual([
    "analytics_counters_daily",
    "analytics_uniques_daily",
    "analytics_canary_failures",
    "caps",
  ]);
  expect(f.meta.uniques_pruned_through_day).toBe(plusDays(today, -91));
  expect(f.meta.analytics_maintenance_day).toBe(today);
});

test("a retention query failure allows settlement and keeps maintenance due", async () => {
  const f = fixture();
  f.meta.analytics_maintenance_day = yesterday;
  f.state.failRetention = true;
  expect(await f.run()).toEqual({ pages: 0, processed: 1 });
  expect(f.meta.analytics_maintenance_day).toBe(yesterday);
  expect(f.logs).toHaveBeenCalledWith("analytics_retention_failed");
  expect(f.events).not.toContain("caps");
  f.state.failRetention = false;
  await f.run();
  expect(f.meta.analytics_maintenance_day).toBe(today);
});

test("a rejected cap refresh keeps maintenance due without blocking settlement", async () => {
  const f = fixture();
  f.meta.analytics_maintenance_day = yesterday;
  f.rpc.updateCapacityCaps = () => Promise.reject(Error("private detail"));
  expect(await f.run()).toEqual({ pages: 0, processed: 1 });
  expect(f.meta.analytics_maintenance_day).toBe(yesterday);
  expect(f.logs).toHaveBeenCalledWith("do_caps_failed");
  expect(JSON.stringify(f.logs.mock.calls)).not.toContain("private detail");
});

test("a hold arriving before maintenance prevents retention", async () => {
  const f = fixture();
  f.meta.analytics_maintenance_day = yesterday;
  f.rpc.pruneExpiredDays = () => {
    f.meta.analytics_recovery_hold = "hold";
    return Promise.resolve({ status: "pruned", prunedThroughDay: old, databaseSizeBytes: 0 });
  };
  expect(await f.error()).toBeInstanceOf(Retry);
  expect(f.events).toEqual(["pango", "write"]);
});

test("generation mismatch returns the pause without falling through into maintenance", async () => {
  const f = fixture();
  f.meta.analytics_maintenance_day = yesterday;
  f.state.stage = undefined;
  f.rpc.sealDay = () =>
    Promise.resolve({ status: "cold_do_unknown", reason: "generation_mismatch" });
  expect(await f.run()).toEqual({ pages: 0, processed: 0, skipped: "generation_mismatch" });
  expect(f.meta.analytics_wipe_paused).toBe("true");
  expect(f.events.at(-1)).toBe("write");
});

for (const marked of [false, true]) {
  test(
    "delayed initial seal preserves newly completed work, already marked: " + String(marked),
    async () => {
      const f = fixture(previous);
      f.state.stage = { ...stage, expectedBreakdownRows: 1, hllDone: false };
      f.rpc.sealDay = () => {
        // Another tick commits its final page and may confirm the wipe first.
        f.state.stage = { ...stage, expectedBreakdownRows: 1, wipeConfirmed: marked };
        return Promise.resolve({ status: "cold_do_unknown", reason: "generation_mismatch" });
      };
      expect(await f.run()).toMatchObject({ processed: 0, skipped: "generation_mismatch" });
      expect(f.meta.analytics_wipe_paused).toBeUndefined();
      expect(f.state.stage.wipeConfirmed).toBe(true);
      expect(await f.run()).toEqual({ pages: 0, processed: 1, skipped: "generation_mismatch" });
      expect(f.events.filter((e) => e === "promotion")).toHaveLength(1);
      expect(f.events.some((e) => e.startsWith("ack:"))).toBe(false);
    },
  );
}
test("a still partial stage pauses on a confirmed generation change", async () => {
  const f = fixture();
  f.state.stage = { ...stage, hllDone: false };
  f.rpc.sealDay = () =>
    Promise.resolve({ status: "cold_do_unknown", reason: "generation_mismatch" });
  expect(await f.run()).toMatchObject({ processed: 0, skipped: "generation_mismatch" });
  expect(f.meta.analytics_wipe_paused).toBe("true");
  expect(f.state.stage.wipeConfirmed).toBeUndefined();
});
test("a delayed initial seal cannot apply to the next unfinished day", async () => {
  const f = fixture(previous);
  f.state.stage = undefined;
  f.rpc.sealDay = () => {
    f.state.day = yesterday;
    f.state.stage = { ...stage, sealId: "next", expectedBreakdownRows: 1 };
    return Promise.resolve({ status: "cold_do_unknown", reason: "generation_mismatch" });
  };
  expect(await f.error()).toBeInstanceOf(Retry);
  expect(f.meta.analytics_wipe_paused).toBeUndefined();
  expect(f.state.stage).toMatchObject({ sealId: "next" });
  expect(f.state.stage).not.toHaveProperty("wipeConfirmed");
});

test("a late initial mismatch retires only the original terminal day", async () => {
  const f = fixture(previous);
  f.state.stage = undefined;
  f.rpc.sealDay = () => {
    f.state.day = yesterday;
    f.queue.push(terminal(previous), terminal(yesterday));
    return Promise.resolve({ status: "cold_do_unknown", reason: "generation_mismatch" });
  };
  expect(await f.run()).toMatchObject({ processed: 0, skipped: "generation_mismatch" });
  expect(f.meta.analytics_wipe_paused).toBe("true");
  expect(f.queue.map((row) => row.doAcked)).toEqual([true, false]);
});

test("a matching terminal ACK cannot strand a second complete day of the wiped generation", async () => {
  const f = fixture(previous);
  f.state.stage = undefined;
  f.rpc.sealDay = () => {
    f.state.day = yesterday;
    f.queue.push(terminal(previous));
    f.state.stage = { ...stage, sealId: "next", expectedBreakdownRows: 1 };
    return Promise.resolve({ status: "cold_do_unknown", reason: "generation_mismatch" });
  };
  expect(await f.run()).toMatchObject({ processed: 0, skipped: "generation_mismatch" });
  expect(f.queue[0].doAcked).toBe(true);
  expect(f.meta.analytics_wipe_paused).toBeUndefined();
  expect(f.state.stage).toMatchObject({ sealId: "next", wipeConfirmed: true });
  expect(await f.run()).toMatchObject({ processed: 1, skipped: "generation_mismatch" });
});
test("ambiguous retention commit stops without replay or cap refresh", async () => {
  const f = fixture();
  f.meta.analytics_maintenance_day = yesterday;
  f.state.afterWrite = () => {
    throw new db.CommitUnknown();
  };
  expect(await f.error()).toBeInstanceOf(db.CommitUnknown);
  expect(f.events.filter((e) => e === "analytics_uniques_daily")).toHaveLength(1);
  expect(f.events).not.toContain("caps");
  expect(f.events).not.toContain("promotion");
});

test("an ambiguous mismatch cleanup cannot trigger a second attempt", async () => {
  const f = fixture();
  f.state.finish = () => {
    f.days.set(yesterday, { status: "pending", attempts: 1 });
    f.state.stage = undefined;
    return undefined;
  };
  f.state.afterWrite = () => {
    throw new db.CommitUnknown();
  };
  expect(await f.error()).toBeInstanceOf(db.CommitUnknown);
  expect(f.days.get(yesterday)).toEqual({ status: "pending", attempts: 1 });
  expect(f.events).not.toContain("pending");
});

test("post-commit ack bookkeeping failure is not a settlement failure", async () => {
  const f = fixture();
  f.rpc.ackFlushedDay = () => {
    f.state.afterWrite = () => {
      throw new db.CommitUnknown();
    };
    return Promise.reject(Error("reply lost"));
  };
  expect(await f.error()).toBeInstanceOf(db.CommitUnknown);
  expect(f.events.filter((e) => e === "write")).toHaveLength(1);
  expect(f.events).not.toContain("pending");
});

test("two pruned days in the same tick alert after the second commit", async () => {
  const f = fixture(old);
  f.state.stage = undefined;
  expect(await f.run()).toEqual({ pages: 0, processed: 2 });
  expect(f.logs).toHaveBeenCalledWith("analytics_consecutive_loss", previous);
  expect(f.state.day).toBe(yesterday);
});

test("a coverage loss follows a prior tick's committed loss", async () => {
  const f = fixture();
  f.days.set(previous, { status: "lost", attempts: 0 });
  f.state.finish = () => {
    f.days.set(yesterday, { status: "lost", attempts: 0 });
    f.state.day = today;
    return stage;
  };
  await f.run();
  expect(f.logs).toHaveBeenCalledWith("analytics_consecutive_loss", yesterday);
});

test("unconfirmed losses are not announced before commit", async () => {
  const f = fixture();
  f.days.set(previous, { status: "lost", attempts: 0 });
  f.state.stage = undefined;
  f.state.afterWrite = () => {
    throw new db.CommitUnknown();
  };
  expect(await f.error()).toBeInstanceOf(db.CommitUnknown);
  expect(f.logs).not.toHaveBeenCalledWith("analytics_consecutive_loss", yesterday);
  delete f.state.afterWrite;
  await f.run();
  expect(f.logs).toHaveBeenCalledWith("analytics_consecutive_loss", yesterday);
});

test("four committed count mismatches alert on the fourth tick", async () => {
  const f = fixture();
  f.state.finish = () => {
    const attempts = (f.days.get(yesterday)?.attempts ?? 0) + 1;
    f.days.set(yesterday, { status: "pending", attempts });
    return undefined;
  };
  for (let i = 0; i < 3; i++) await f.run();
  expect(f.logs).not.toHaveBeenCalled();
  await f.run();
  expect(f.logs).toHaveBeenCalledWith("analytics_day_pending", yesterday);
});

test("a fourth retry is not announced until its commit is confirmed", async () => {
  const f = fixture();
  f.days.set(yesterday, { status: "pending", attempts: 3 });
  f.state.finish = () => {
    throw Error("failure");
  };
  f.state.afterWrite = () => {
    throw new db.CommitUnknown();
  };
  expect(await f.error()).toBeInstanceOf(db.CommitUnknown);
  expect(f.logs).not.toHaveBeenCalledWith("analytics_day_pending", yesterday);
  f.state.finish = () => {
    throw new Retry();
  };
  expect(await f.error()).toBeInstanceOf(Retry);
  expect(f.logs).toHaveBeenCalledWith("analytics_day_pending", yesterday);
});

test("an old unfinished frontier alerts without a pending row even on timeout", async () => {
  const f = fixture(old);
  f.state.finish = () => {
    f.state.now += 22000;
    throw new db.Timeout();
  };
  expect(await f.error()).toBeInstanceOf(db.Timeout);
  expect(f.logs).toHaveBeenCalledWith("analytics_day_pending", old);
  expect(f.events).not.toContain("write");
});

test("a late promotion error keeps its identity, logs safely and starts no write", async () => {
  const f = fixture();
  const error = Error("private detail");
  f.state.finish = () => {
    f.state.now += 20001;
    throw error;
  };
  expect(await f.error()).toBe(error);
  expect(f.logs).toHaveBeenCalledWith("analytics_rollup_failed", yesterday);
  expect(JSON.stringify(f.logs.mock.calls)).not.toContain("private detail");
  expect(f.events).not.toContain("write");
});

test("a bounded promotion timeout is observable before a frontier has aged", async () => {
  const f = fixture();
  f.state.finish = () => {
    f.state.now += 22000;
    throw new db.Timeout();
  };
  expect(await f.error()).toBeInstanceOf(db.Timeout);
  expect(f.logs).toHaveBeenCalledWith("analytics_rollup_failed", yesterday);
  expect(f.events).not.toContain("write");
});

test("an ordinary deadline skip before promotion stays quiet", async () => {
  const f = fixture();
  f.rpc.pruneExpiredDays = () => {
    f.state.now += 20000;
    return Promise.resolve({ status: "pruned", prunedThroughDay: old, databaseSizeBytes: 0 });
  };
  expect(await f.error()).toBeInstanceOf(db.Timeout);
  expect(f.logs).not.toHaveBeenCalled();
  expect(f.events).toEqual(["pango"]);
});

for (const offset of [6 * 60000, 15 * 60000, 15 * 60000 + 1]) {
  test(`slot 95 reporting window controls publication at UTC midnight plus ${String(offset)}ms`, async () => {
    const f = fixture();
    f.state.clockMs = Date.parse(today) + offset;
    f.state.stage = { ...stage, canarySlotsHi: (1n << 47n) - 1n, browserIngestSlotsHi: 0n };
    const ack = mock(() => Promise.resolve({ status: "acked" as const }));
    f.rpc.ackFlushedDay = ack;
    const due = offset > 15 * 60000;
    expect(await f.run()).toEqual({ pages: 0, processed: due ? 1 : 0 });
    expect(f.events.includes("promotion")).toBe(due);
    expect(ack).toHaveBeenCalledTimes(due ? 1 : 0);
  });
}

for (const reason of ["generation_mismatch", "pruned_expired"]) {
  test(`breakdown read after staging treats ${reason} distinctly`, async () => {
    const f = fixture(previous);
    f.state.stage = { ...stage, expectedBreakdownRows: 1 };
    f.rpc.readPage = () => Promise.resolve({ status: "seal_invalidated" });
    f.rpc.sealDay = () => Promise.resolve({ status: "cold_do_unknown", reason });
    const ack = mock(() => Promise.resolve({ status: "acked" as const }));
    f.rpc.ackFlushedDay = ack;
    const wipe = reason === "generation_mismatch";
    const result = await f.run();
    expect(ack).toHaveBeenCalledTimes(wipe ? 0 : 2);
    expect(result).toEqual(
      wipe
        ? { pages: 0, processed: 1, skipped: "generation_mismatch" }
        : { pages: 0, processed: 2 },
    );
    expect(f.days.has(yesterday)).toBe(!wipe);
    if (wipe) expect(f.logs).toHaveBeenCalledWith("generation_mismatch");
  });
}

test("positive browser coverage makes a final slot failure immaterial", async () => {
  const f = fixture();
  f.state.clockMs = Date.parse(today) + 6 * 60000;
  f.state.stage = { ...stage, canarySlotsHi: 0n, browserIngestSlotsHi: 1n << 47n };
  expect(await f.run()).toEqual({ pages: 0, processed: 1 });
});
test("a deferred day is published once when the reporting window closes", async () => {
  const f = fixture();
  f.state.clockMs = Date.parse(today) + 6 * 60000;
  f.state.stage = { ...stage, canarySlotsHi: 0n, browserIngestSlotsHi: 0n };
  const ack = mock(() => Promise.resolve({ status: "acked" as const }));
  f.rpc.ackFlushedDay = ack;
  expect((await f.run()).processed).toBe(0);
  f.state.clockMs += 10 * 60000;
  expect((await f.run()).processed).toBe(1);
  expect((await f.run()).processed).toBe(0);
  expect(ack).toHaveBeenCalledTimes(1);
});

test("a late wipe observer retires the winner's ACK and stops even at the cutoff", async () => {
  const f = fixture(previous);
  f.state.stage = { ...stage, expectedBreakdownRows: 1 };
  f.rpc.readPage = () => Promise.resolve({ status: "seal_invalidated" });
  f.rpc.sealDay = () => {
    f.state.stage = undefined;
    f.queue.push(terminal(previous));
    f.state.now += 20000;
    return Promise.resolve({ status: "cold_do_unknown", reason: "generation_mismatch" });
  };
  expect(await f.run()).toEqual({ pages: 0, processed: 0, skipped: "generation_mismatch" });
  expect(f.queue[0].doAcked).toBe(true);
  expect(f.meta.analytics_wipe_paused).toBe("true");
  expect(f.events).not.toContain("promotion");
  expect(f.events.some((e) => e.startsWith("ack:"))).toBe(false);
});

test("wipe survives a busy promotion and does not repeat the breakdown RPC", async () => {
  const f = fixture(previous);
  f.state.stage = { ...stage, expectedBreakdownRows: 1 };
  const read = mock(() => Promise.resolve({ status: "seal_invalidated" as const }));
  f.rpc.readPage = read;
  f.rpc.sealDay = () =>
    Promise.resolve({ status: "cold_do_unknown", reason: "generation_mismatch" });
  f.state.promotionBusy = true;
  expect(await f.error()).toBeInstanceOf(Retry);
  expect(f.state.stage.wipeConfirmed).toBe(true);
  f.state.promotionBusy = false;
  expect(await f.run()).toEqual({ pages: 0, processed: 1, skipped: "generation_mismatch" });
  expect(read).toHaveBeenCalledTimes(1);
  expect(f.events.some((e) => e.startsWith("ack:"))).toBe(false);
});

for (const mode of ["active", "disabled", "transport", "hold", "inactive"]) {
  test("browser token alarm via cron probe: " + mode, async () => {
    const f = fixture(today);
    const scheduledStartedAtMs = Date.parse(today);
    f.state.now = scheduledStartedAtMs;
    f.meta.analytics_generation_start_day = old;
    f.meta.analytics_generation_activated_at = old;
    if (mode === "hold") f.meta.analytics_recovery_hold = "op";
    if (mode === "inactive") delete f.meta.analytics_start_day;
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      mode === "transport"
        ? new Response(null, { status: 502 })
        : Response.json(
            {
              ok: false,
              code: mode === "disabled" ? "disabled" : "token_secret_unconfigured",
              generationId: null,
            },
            { status: 503, headers: { "X-Docolin-Canary": "1" } },
          ),
    );
    try {
      const result = await probe(
        { DOCOLIN_BASE_URL: "https://offline.invalid", ANALYTICS_CANARY_SECRET: "test" },
        scheduledStartedAtMs,
      );
      await f.run(
        await parseRollup(
          new Request("https://offline.invalid", {
            method: "POST",
            body: JSON.stringify({ scheduledStartedAtMs, ...result }),
          }),
        ),
      );
      expect(
        f.logs.mock.calls.filter(([code]) => code === "browser_token_secret_unconfigured"),
      ).toEqual(mode === "active" ? [["browser_token_secret_unconfigured"]] : []);
      expect(f.events.filter((e) => e === "failure:token_secret_unconfigured")).toHaveLength(
        mode === "active" ? 1 : 0,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
}
