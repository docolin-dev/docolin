import { EventEmitter } from "node:events";
import { test, expect, spyOn } from "bun:test";
import { Pool } from "@neondatabase/serverless";
import { operate } from "./operator";
import { withBoundedAnalyticsTx } from "./db";
import type { Context, Rpc } from "./types";
import { dayAt } from "./accumulator/storage";

// The real transaction, Drizzle and operator code run against a scripted
// wire client. No sockets or shared module replacements.
const target = {
  targetId: "test",
  databaseName: "test",
  canonicalEndpointHost: "offline.invalid",
  effectivePort: "5432" as const,
  verifiedDatabaseUrl: "postgresql://a:b@offline.invalid:5432/test",
};
const pin = "a".repeat(64);
function fixture(mode: "activation" | "hold" | "disconnect"): {
  restore: () => void;
  state: () => { locked: boolean; committed: boolean; releases: number; discard: boolean };
  supersede: () => void;
  emitClient: () => void;
  emitPool: () => void;
  uncaught: unknown[];
} {
  let locked = false,
    committed = false,
    releases = 0,
    discard = false;
  let owner = "op";
  let emitPool: () => void;
  const uncaught: unknown[] = [];
  const connection = Object.assign(new EventEmitter(), {
    release(destroy: boolean) {
      releases++;
      discard = destroy;
    },
    query(statement: string | { text: string; rowMode?: string }) {
      const query = typeof statement === "string" ? statement : statement.text;
      if (query.startsWith("BEGIN")) return { rows: [] };
      if (query.includes("pg_advisory_xact_lock")) locked = true;
      else if (query.includes("current_database()"))
        return { rows: [{ db: "test", marker: "test" }] };
      else if (query.startsWith("select key,value"))
        return {
          rows:
            mode === "hold"
              ? [
                  { key: "analytics_recovery_hold", value: owner },
                  { key: "analytics_epoch", value: "1" },
                  { key: "analytics_do_object_id_hex", value: pin },
                ]
              : [],
        };
      else if (query.includes('from "analytics_recovery_ops"')) {
        const entry: Partial<Record<string, string | number>> = {
          op_id: "op",
          status: "held",
          start_day: "2026-01-01",
          captured_epoch: 1,
          do_object_id_hex: pin,
        };
        const fields = query
          .split(" from ")[0]
          .split(",")
          .map((name) => name.split('"').at(-2));
        return { rows: [fields.map((k) => entry[k ?? ""] ?? null)] };
      } else if (query === "COMMIT") {
        committed = true;
        locked = false;
        if (mode === "disconnect") {
          // Driver emits independently of the query rejection. Capture what
          // would escape the socket callback before rejecting COMMIT.
          return new Promise<never>((_, reject) => {
            queueMicrotask(() => {
              const error = Error("simulated lost reply");
              try {
                connection.emit("error", error);
              } catch (cause) {
                uncaught.push(cause);
              }
              reject(error);
            });
          });
        }
      } else if (query === "ROLLBACK") locked = false;
      else if (!query.startsWith("insert into meta")) throw Error("Unexpected query " + query);
      return { rows: [] };
    },
  });
  const connect = spyOn(Pool.prototype, "connect").mockImplementation(function (this: Pool) {
    emitPool = () => {
      this.emit("error", Error("socket closed"));
    };
    return Promise.resolve(connection);
  } as never);
  return {
    uncaught,
    emitClient: () => {
      connection.emit("error", Error("socket closed"));
    },
    emitPool: () => {
      emitPool();
    },
    restore: () => {
      connect.mockRestore();
    },
    state: () => ({ locked, committed, releases, discard }),
    supersede: () => {
      owner = "new";
    },
  };
}
function context(rpc: Partial<Rpc>): Context {
  return { target, id: pin, pin, started: Date.now(), rpc: rpc as Rpc };
}
const live = {
  doObjectIdHex: pin,
  ingestStartDay: dayAt(Date.now()),
  generationId: "generation",
  initializedAt: "2026-01-01T00:00:00Z",
  doEnvFenceOpId: null,
  recoveryHoldOpId: null,
};
test("a lost COMMIT reply is distinguished from a pre-commit error and discards the connection", async () => {
  const f = fixture("disconnect");
  try {
    let error: unknown;
    try {
      await withBoundedAnalyticsTx(target, () => Promise.resolve());
    } catch (e) {
      error = e;
    }
    expect(f.uncaught).toHaveLength(0);
    expect(f.state().committed).toBe(true);
    expect(error?.constructor.name).toBe("CommitUnknown");
    expect(f.state()).toMatchObject({ releases: 1, discard: true });
  } finally {
    f.restore();
  }
});
test("activation can replay an explicit saved day after midnight", async () => {
  const f = fixture("activation");
  try {
    const ctx = context({
      getStatus: () => Promise.resolve(live),
      activate: (day) => Promise.resolve({ ...live, status: "activated", ingestStartDay: day }),
    });
    expect(await operate(ctx, { action: "activate", startDay: live.ingestStartDay })).toMatchObject(
      { status: "activated", ingestStartDay: live.ingestStartDay },
    );
  } finally {
    f.restore();
  }
});
test("reassert releases the frontier before either DO RPC", async () => {
  const f = fixture("hold");
  const locks: boolean[] = [];
  try {
    const ctx = context({
      getStatus: () => {
        locks.push(f.state().locked);
        return Promise.resolve(live);
      },
      setRecoveryHold: () => {
        locks.push(f.state().locked);
        return Promise.resolve({ status: "held", holdOpId: "op" });
      },
    });
    await operate(ctx, { action: "reassert_hold", opId: "op" });
    expect(locks).toEqual([false, false]);
  } finally {
    f.restore();
  }
});
test("a superseded reassertion cannot take the successor's observed hold", async () => {
  const f = fixture("hold");
  let called = false;
  try {
    const ctx = context({
      getStatus: () => {
        f.supersede();
        return Promise.resolve({ ...live, recoveryHoldOpId: "new" });
      },
      setRecoveryHold: () => {
        called = true;
        return Promise.resolve({ status: "held", holdOpId: "op" });
      },
    });
    let error: unknown;
    try {
      await operate(ctx, { action: "reassert_hold", opId: "op" });
    } catch (e) {
      error = e;
    }
    expect(called).toBe(false);
    expect(error).toMatchObject({ code: "hold_conflict" });
  } finally {
    f.restore();
  }
});

test("checked-out client and pool errors do not escape the driver event callback", async () => {
  const f = fixture("disconnect");
  try {
    const escaped: unknown[] = [];
    const result = await withBoundedAnalyticsTx(target, () => {
      for (const emit of [f.emitClient, f.emitPool]) {
        try {
          emit();
        } catch (error) {
          escaped.push(error);
        }
      }
      return Promise.resolve();
    }).catch((error: unknown) => error);
    expect(escaped).toHaveLength(0);
    expect(result?.constructor.name).toBe("CommitUnknown");
    expect(f.state()).toMatchObject({ releases: 1, discard: true });
  } finally {
    f.restore();
  }
});
