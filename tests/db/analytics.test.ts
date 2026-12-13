import { verifyFoundation, journalSequenceDefault } from "../../scripts/verify-analytics-target";
import { expect, test, mock, spyOn } from "bun:test";
import {
  createVerifiedTestDb,
  getVerifiedTestDatabaseUrl,
} from "../../scripts/verify-db-test-preload";
import type { Row } from "../../src/lib/server/analytics/accumulator/storage";
import { hllRegisterOf } from "../../src/lib/server/analytics/accumulator/hll";
import { targetFor } from "../../src/lib/server/analytics/db-target";
import {
  type Tx,
  withBoundedPromotion,
  withBoundedAnalyticsTx,
} from "../../src/lib/server/analytics/db";
import { readCompletion, applyCompletion } from "../../src/lib/server/analytics/operator";
import {
  analyticsFlushProgress,
  analyticsRecoveryOps,
} from "../../src/lib/server/db/schema/analytics";
import {
  confirmWipe,
  frontier,
  stagePage,
  prepareSettlement,
  promote,
  pruneAnalyticsDays,
  Retry,
} from "../../src/lib/server/analytics/settle";
import { sql as statement } from "drizzle-orm";

import { clearStage, storeMeta, metadata } from "../../src/lib/server/analytics/metadata";
import { observePango } from "../../src/lib/server/analytics/rollup";
const sql = createVerifiedTestDb();

test("0033 through 0037 and the HLL extension are ready on the verified branch", async () => {
  const [row] = await sql.query(
    "SELECT (select extversion from pg_extension where extname='hll') as version, (select count(*)::int from information_schema.tables where table_schema='public' and (left(table_name,10)='analytics_' or table_name in ('pango_history','pango_observation_days'))) as tables",
  );
  expect(row.tables).toBe(15);
  await verifyFoundation(getVerifiedTestDatabaseUrl());
  expect(Number(String(row.version).split(".")[1])).toBeGreaterThanOrEqual(19);
  console.log("PostgreSQL hll", row.version);
});
test("actual HLL registers match the accumulator at the endpoints and zero suffix", async () => {
  const hashes = [0n, 2047n, 2048n, 4095n, 1n << 41n, (1n << 41n) + 2047n, 1n << 49n];
  const cases = hashes.map((hash) => {
    const { rank, index } = hllRegisterOf(hash);
    return [String(hash), String(rank ? BigInt(index) | (1n << BigInt(10 + rank)) : 0n)];
  });
  const [row] = await sql.query(
    `WITH input AS (SELECT * FROM unnest($1::bigint[],$2::bigint[]) t(original, rebuilt)),
 sketches as (select hll_add(hll_empty(11,5,0,1),original::hll_hashval) AS a,
 hll_add(hll_empty(11,5,0,1),rebuilt::hll_hashval) AS b FROM input)
 SELECT bool_and(a=b AND hll_type(a)<>2) as matched, hll_cardinality(hll_union_agg(a)) as cardinality FROM sketches`,
    [cases.map((c) => c[0]), cases.map((c) => c[1])],
  );
  expect(row.matched).toBe(true);
  expect(Math.round(Number(row.cardinality))).toBe(2);
});
test("orphaned dominance bounds cannot satisfy a nullable foreign key", async () => {
  try {
    await sql.query(
      "INSERT INTO analytics_dominance_bounds(subject_type,subject_id,metric) VALUES ('doco',gen_random_uuid(),'test')",
    );
  } catch (error) {
    expect(error).toMatchObject({ code: "23514" });
    return;
  }
  throw Error("Orphaned bound accepted");
});

const targetId = String(process.env.ANALYTICS_DB_TARGET_ID);
const target = { ...targetFor(getVerifiedTestDatabaseUrl(), targetId), targetId };
test("end-to-end stage and promotion, rolled back", async () => {
  const rollback = new Error("test rollback");
  try {
    await withBoundedPromotion(target, async (tx) => {
      const day = "2087-01-03",
        sealId = crypto.randomUUID(),
        generationId = crypto.randomUUID();
      await tx
        .insert(analyticsFlushProgress)
        .values({
          day,
          sealId,
          generationId,
          expectedCounterRows: 1,
          expectedHllRows: 1,
          countersDone: true,
          hllDone: true,
        })
        .returning();
      await stagePage(tx, day, sealId, "counters", [
        {
          class: "doco_headlines",
          subject_type: "site",
          subject_id: "",
          metric: "reads",
          bucket: "",
          n: 3,
        },
      ]);
      await stagePage(tx, day, sealId, "hll", [
        {
          scope: "site",
          subject_id: "",
          key_id: "test",
          sketch: new Uint8Array([1, 0, 0, 1, 7, 255, 31]),
        },
      ]);
      await storeMeta(tx, {
        analytics_epoch: "1",
        analytics_start_day: day,
        breakdowns_start_day: day,
        breakdowns_publish_enabled: "true",
        analytics_do_generation_id: generationId,
        analytics_do_object_id_hex: "pin",
      });
      const finalize = await prepareSettlement(tx, {
        day,
        first: day,
        epoch: "1",
        generation: generationId,
        pin: "pin",
      });
      return async () => {
        expect(await finalize()).toBeDefined();
        const [row] = (
          await tx.execute(
            statement`select reads::int,round(hll_cardinality(sketch))::int as readers from analytics_uniques_yearly where year=2087 and scope='site'`,
          )
        ).rows;
        expect(row).toEqual({ reads: 3, readers: 2 });
        throw rollback;
      };
    });
  } catch (error) {
    if (error === rollback) return;
    throw error;
  }
  throw Error("Expected rollback");
}, 30000);

test("a recovery hold between preparation and publication rolls back every aggregate", async () => {
  const day = "2088-01-02",
    sealId = crypto.randomUUID(),
    generation = crypto.randomUUID();
  let prepared = false;
  try {
    await withBoundedPromotion(target, async (tx) => {
      await storeMeta(tx, {
        analytics_epoch: "1",
        analytics_start_day: day,
        breakdowns_start_day: day,
        breakdowns_publish_enabled: "true",
        analytics_do_generation_id: generation,
        analytics_do_object_id_hex: "pin",
      });
      await tx.insert(analyticsFlushProgress).values({
        day,
        sealId,
        generationId: generation,
        expectedCounterRows: 1,
        expectedHllRows: 0,
        countersDone: true,
        hllDone: true,
      });
      await stagePage(tx, day, sealId, "counters", [
        {
          class: "doco_headlines",
          subject_type: "site",
          subject_id: "",
          metric: "reads",
          bucket: "",
          n: 1,
        },
      ]);
      const finalize = await prepareSettlement(tx, {
        day,
        first: day,
        epoch: "1",
        generation,
        pin: "pin",
      });
      const before = await tx.execute(
        statement`select n from analytics_counters_daily where day=${day}`,
      );
      expect(before.rows.length).toBe(1);
      prepared = true;
      await storeMeta(tx, { analytics_recovery_hold: "test" });
      return finalize;
    });
    throw Error("Stale aggregate published");
  } catch (error) {
    expect(prepared).toBe(true);
    expect(error).toBeInstanceOf(Retry);
  }
  const [row] = await sql.query(
    "select count(*)::int n from analytics_counters_daily where day=$1",
    [day],
  );
  expect(row.n).toBe(0);
}, 30000);

test("Pango records a null baseline once and excludes detached or unpublished documents", async () => {
  const rollback = new Error("rollback");
  try {
    await withBoundedAnalyticsTx(
      target,
      async (tx) => {
        for (const query of [
          "create temp table projects (id int primary key)",
          "create temp table git_sources(id int,project_id int)",
          "create temp table docos(id int,project_id int,git_source_id int,latest_published_version_id int,path_in_source text)",
          "create temp table versions (id int,doco_id int,verification_score int,verification_stamp_count int)",
          "create temp table pango_history(version_id int,day date,score int,stamp_count int,primary key(version_id,day))",
          "create temp table pango_observation_days(day date primary key)",
          "insert into pg_temp.projects values(1)",
          "insert into pg_temp.git_sources values(1,1)",
          "insert into pg_temp.docos values(1,1,1,1,'a'),(2,1,null,2,'b'),(3,1,1,null,'c')",
          "insert into pg_temp.versions values(1,1,null,0),(2,2,10,1),(3,3,5,1)",
        ])
          await tx.execute(statement.raw(query));
        await storeMeta(tx, {
          pango_history_enabled: "true",
          pango_history_last_day: "2000-01-01",
        });
        await observePango(tx);
        const observed = await metadata(tx);
        expect(observed.pango_history_last_day).not.toEqual("2000-01-01");
        await observePango(tx);
        const data = await tx.execute(
          statement`select version_id,score,stamp_count from pg_temp.pango_history`,
        );
        expect(data.rows).toEqual([{ version_id: 1, score: null, stamp_count: 0 }]);
        throw rollback;
      },
      "pango",
    );
  } catch (error) {
    if (error === rollback) return;
    throw error;
  }
  throw Error("Expected rollback");
}, 30000);

test("recovery checks settings twice and keeps a held recovery retryable", async () => {
  const rollback = new Error("rollback");
  try {
    await withBoundedAnalyticsTx(target, async (tx) => {
      const opId = crypto.randomUUID(),
        pin = "a".repeat(64),
        day = "2089-01-01";
      for (const name of [
        "meta",
        "analytics_flush_progress",
        "analytics_flush_counters_stage",
        "analytics_flush_hll_stage",
        "analytics_days",
        "analytics_recovery_ops",
      ]) {
        await tx.execute(
          statement.raw(
            "CREATE TEMP TABLE " +
              name +
              " (LIKE public." +
              name +
              " INCLUDING ALL) ON COMMIT DROP",
          ),
        );
      }
      await storeMeta(tx, {
        analytics_recovery_hold: opId,
        analytics_epoch: "1",
        analytics_do_object_id_hex: pin,
        breakdowns_publish_enabled: "true",
      });
      await tx
        .insert(analyticsRecoveryOps)
        .values({ opId, status: "held", startDay: day, capturedEpoch: 1, doObjectIdHex: pin });
      const rejectMismatch = async (action: Promise<unknown>): Promise<void> => {
        try {
          await action;
        } catch (error) {
          expect(error).toMatchObject({ code: "breakdowns_config_mismatch", status: 409 });
          return;
        }
        throw Error("Expected recovery configuration error");
      };
      await rejectMismatch(readCompletion(tx, opId, pin));
      await tx.execute(statement`delete from pg_temp.meta where key='breakdowns_publish_enabled'`);
      expect(await readCompletion(tx, opId, pin)).toEqual({ minimum: day });
      const saved = {
        opId,
        generationId: "new",
        ingestStartDay: day,
        completedAt: "2088-12-31T12:00:00Z",
        status: "completed" as const,
      };
      await storeMeta(tx, { breakdowns_start_day: day });
      await rejectMismatch(applyCompletion(tx, await metadata(tx), opId, pin, saved));
      expect(await metadata(tx)).toMatchObject({
        analytics_recovery_hold: opId,
        analytics_epoch: "1",
      });
      await tx.execute(statement`delete from pg_temp.meta where key='breakdowns_start_day'`);
      const result = await applyCompletion(tx, await metadata(tx), opId, pin, saved);
      expect(result).toMatchObject({ status: "completed", startDay: day, appliedEpoch: 2 });
      const meta = await metadata(tx);
      expect(meta.analytics_recovery_hold).toBeUndefined();
      expect(meta).toMatchObject({
        analytics_epoch: "2",
        analytics_start_day: day,
        breakdowns_start_day: day,
        breakdowns_publish_enabled: "true",
        pango_history_enabled: "true",
      });
      expect(
        (await tx.execute(statement`select day from pg_temp.analytics_days`)).rows,
      ).toHaveLength(0);
      throw rollback;
    });
  } catch (error) {
    if (error === rollback) return;
    throw error;
  }
  throw Error("Expected rollback");
}, 30000);

test("HTTP and interactive batches agree on raw dates, arrays and transaction settings", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { createRequestDb, runWithDb, executeHttpBatch } = await import("../../src/lib/server/db");
  const { neonConfig } = await import("@neondatabase/serverless");
  const prior = neonConfig.poolQueryViaFetch;
  const results: Record<string, unknown>[][][] = [];
  try {
    for (const http of [true, false]) {
      neonConfig.poolQueryViaFetch = http;
      const handle = createRequestDb(getVerifiedTestDatabaseUrl);
      try {
        const batch = await runWithDb(handle.db, () =>
          executeHttpBatch([
            statement`select current_setting('transaction_isolation') as isolation, current_setting('transaction_read_only') as ro`,
            statement`select '2026-01-02'::date as d, array['2026-01-02'::date] as dates, '2026-01-02 00:00:00+00'::timestamptz as ts`,
          ]),
        );
        expect(batch[0]).toEqual([{ isolation: "repeatable read", ro: "on" }]);
        expect(batch[1][0].d).toBe("2026-01-02");
        expect(typeof batch[1][0].ts).toBe("string");
        results.push(batch);
      } finally {
        await handle.close();
      }
    }
  } finally {
    neonConfig.poolQueryViaFetch = prior;
  }
  expect(results[0]).toEqual(results[1]);
}, 30000);

// A second tick must yield before any speculative work. The first connection
// keeps its transaction open while the second checks the preparation lock.
test("a competing promotion yields before preparing aggregates", async () => {
  let prepared = false;
  await withBoundedPromotion(target, async () => {
    let outcome: unknown;
    try {
      await withBoundedPromotion(target, () => {
        prepared = true;
        return Promise.resolve(() => Promise.resolve());
      });
    } catch (e) {
      outcome = e;
    }
    expect(prepared).toBe(false);
    expect(outcome).toBeInstanceOf(Retry);
    return () => Promise.resolve();
  });
}, 30000);

for (const race of ["baseline", "staged", "terminal", "staged-lost", "terminal-lost"]) {
  test(
    "two-session settlement race with rebuild, hold, late failure or wipe: " + race,
    () => settlementRace(race),
    120000,
  );
}

async function settlementRace(race: string): Promise<void> {
  const lost = race.endsWith("-lost");
  const early = race.startsWith("staged");
  const fixture = "analytics_race_" + crypto.randomUUID().replaceAll("-", "");
  const tables = [
    "meta",
    "analytics_days",
    "analytics_canary_failures",
    "analytics_flush_progress",
    "analytics_flush_counters_stage",
    "analytics_flush_hll_stage",
    "analytics_breakdown_snapshots",
    "analytics_dominance_bounds",
    "analytics_totals",
    "analytics_counters_daily",
    "analytics_years",
    "analytics_uniques_daily",
    "analytics_uniques_yearly",
  ];
  const day = "2088-02-01",
    sealId = crypto.randomUUID(),
    generation = crypto.randomUUID();
  const candidate = { day, first: day, epoch: "1", generation, pin: "pin" };
  const useFixture = async (tx: Tx): Promise<void> => {
    await tx.execute(statement.raw("SET LOCAL search_path TO " + fixture + ", public"));
  };
  const breakdowns = {
    seal: sealId,
    rows: ["0-25", "75-100"].map((bucket) => ({
      subject_type: "site",
      subject_id: "",
      metric: "scroll_depth",
      bucket,
      n: 50,
    })),
  };
  const stage = async (tx: Tx, n: number): Promise<void> => {
    await tx.insert(analyticsFlushProgress).values({
      day,
      sealId,
      generationId: generation,
      expectedCounterRows: 1,
      expectedHllRows: 2,
      expectedBreakdownRows: 2,
      canarySlotsLo: (1n << 48n) - 1n,
      canarySlotsHi: (1n << (lost ? 40n : 47n)) - 1n,
      countersDone: true,
      hllDone: true,
    });
    const sketch = new Uint8Array([1, ...Array.from({ length: 60 }, (_, i) => [0, i, 1]).flat()]);
    await stagePage(
      tx,
      day,
      sealId,
      "hll",
      ["site", "site_leave"].map((scope) => ({
        scope,
        subject_id: "",
        key_id: generation,
        sketch,
      })),
    );
    await stagePage(tx, day, sealId, "counters", [
      {
        class: "doco_headlines",
        subject_type: "site",
        subject_id: "",
        metric: "reads",
        bucket: "",
        n,
      },
    ]);
  };
  await withBoundedAnalyticsTx(target, async (tx) => {
    await tx.execute(statement.raw("create schema " + fixture));
    for (const name of tables)
      await tx.execute(
        statement.raw(
          "create table " + fixture + "." + name + " (like public." + name + " including all)",
        ),
      );
    await useFixture(tx);
    await storeMeta(tx, {
      analytics_epoch: "1",
      analytics_start_day: day,
      breakdowns_start_day: day,
      breakdowns_publish_enabled: "true",
      analytics_do_generation_id: generation,
      analytics_do_object_id_hex: "pin",
    });
    await stage(tx, 100);
    if (lost)
      await tx.execute(
        statement`insert into analytics_canary_failures(day,slot_index,do_generation_id,outcome) select ${day}::date,i,${generation},'disabled' from generate_series(88,95) i`,
      );
  });
  const observe = async (other: Tx): Promise<void> => {
    for (const stale of [
      { pin: "other" },
      { epoch: "2" },
      { generation: "other" },
      { first: "2088-01-01" },
    ]) {
      expect(
        await confirmWipe(other, { ...candidate, ...stale }, sealId).catch((err: unknown) => err),
      ).toBeInstanceOf(Retry);
    }
    expect(
      await confirmWipe(other, candidate, "stale").catch((err: unknown) => err),
    ).toBeInstanceOf(Retry);
    await storeMeta(other, { analytics_recovery_hold: "other" });
    expect(await confirmWipe(other, candidate, sealId).catch((err: unknown) => err)).toBeInstanceOf(
      Retry,
    );
    await other.execute(statement`delete from meta where key='analytics_recovery_hold'`);
    expect((await metadata(other)).analytics_wipe_paused).toBeUndefined();
    // A delayed initial seal has no observed seal ID. On the healthy day
    // it wins before the breakdown reader. On the lost day it arrives later.
    expect(await confirmWipe(other, candidate, early && !lost ? undefined : sealId)).toBe(
      early ? "staged" : "terminal",
    );
  };
  try {
    const actions =
      race === "baseline" ? ["rebuild", "hold", "late failure"] : early ? ["wipe"] : [];
    for (const action of actions) {
      let committed = false;
      try {
        await withBoundedPromotion(target, async (tx) => {
          await useFixture(tx);
          const finalize = await prepareSettlement(tx, candidate, breakdowns);
          expect(
            (
              await tx.execute(
                statement`select published_json from analytics_breakdown_snapshots where published_json is not null`,
              )
            ).rows,
          ).toHaveLength(lost ? 0 : 1);
          await withBoundedAnalyticsTx(target, async (other) => {
            await useFixture(other);
            if (action === "wipe") await observe(other);
            else if (action === "hold")
              await storeMeta(other, { analytics_recovery_hold: "other" });
            else if (action === "late failure") {
              await other.execute(
                statement`insert into analytics_canary_failures(day,slot_index,do_generation_id,outcome) values(${day},95,${generation},'disabled')`,
              );
            } else {
              await clearStage(other, day);
              await stage(other, 200);
            }
          });
          committed = true;
          return finalize;
        });
        throw Error("Stale publication committed");
      } catch (error) {
        expect(committed).toBe(true);
        expect(error).toBeInstanceOf(Retry);
      }
      const [row] = await sql.query(
        "select (select count(*)::int from " +
          fixture +
          ".analytics_totals) totals, (select count(*)::int from " +
          fixture +
          ".analytics_days) outcomes, (select n::int from " +
          fixture +
          ".analytics_flush_counters_stage) staged",
      );
      expect(row).toEqual({ totals: 0, outcomes: 0, staged: early ? 100 : 200 });
      if (action === "hold")
        await withBoundedAnalyticsTx(target, async (tx) => {
          await useFixture(tx);
          await tx.execute(statement`delete from meta where key='analytics_recovery_hold'`);
        });
    }
    await withBoundedPromotion(target, async (tx) => {
      await useFixture(tx);
      const finalize = await prepareSettlement(
        tx,
        candidate,
        early ? { seal: sealId, rows: null, reason: "generation_mismatch" } : breakdowns,
      );
      if (early) {
        // The other observer must neither pause a complete day nor change
        // its marked row revision while the winning promotion is private.
        await withBoundedAnalyticsTx(target, async (other) => {
          await useFixture(other);
          expect(await confirmWipe(other, candidate, lost ? undefined : sealId)).toBe("staged");
          expect((await metadata(other)).analytics_wipe_paused).toBeUndefined();
        });
      }
      return finalize;
    });
    await withBoundedAnalyticsTx(target, async (tx) => {
      await useFixture(tx);
      if (race.startsWith("terminal")) await observe(tx);
      expect((await metadata(tx)).analytics_wipe_paused).toBe(
        race === "baseline" ? undefined : "true",
      );
      expect(
        (
          await tx.execute(statement`select status,do_acked, to_json(degraded_classes) flags,
        (select count(*)::int from analytics_breakdown_snapshots) snapshots,
        (select n::int from analytics_totals where metric='reads') reads from analytics_days`)
        ).rows,
      ).toEqual([
        {
          status: lost ? "lost" : "settled",
          do_acked: race !== "baseline",
          flags:
            lost || race === "baseline"
              ? ["partial_ingest_outage"]
              : early
                ? ["breakdowns_pruned_before_commit"]
                : [],
          snapshots: race === "terminal" ? 1 : 0,
          reads: lost ? null : race === "baseline" ? 200 : 100,
        },
      ]);
    });
  } finally {
    await withBoundedAnalyticsTx(target, async (tx) => {
      await tx.execute(
        statement.raw("drop table " + tables.map((name) => fixture + "." + name).join(",")),
      );
      await tx.execute(statement.raw("drop schema " + fixture + " restrict"));
    });
  }
}

for (const [age, outage] of [
  [90, false],
  [91, true],
  [91, false],
  [395, false],
  [396, false],
] as const) {
  test(`delayed stage at D+${String(age)} preserves coverage and retention (outage=${String(outage)})`, async () => {
    const rollback = Error("rollback retention fixture");
    try {
      await withBoundedPromotion(target, async (tx) => {
        for (const name of [
          "meta",
          "analytics_days",
          "analytics_canary_failures",
          "analytics_flush_progress",
          "analytics_flush_counters_stage",
          "analytics_flush_hll_stage",
          "analytics_totals",
          "analytics_counters_daily",
          "analytics_years",
          "analytics_uniques_daily",
          "analytics_uniques_yearly",
        ])
          await tx.execute(
            statement.raw(
              "create temp table " +
                name +
                " (like public." +
                name +
                " including all) on commit drop",
            ),
          );
        const [clock] = (
          await tx.execute<{ day: string; today: string }>(
            statement`select d::text today, (d-${age}::int)::text AS day from (select (clock_timestamp() at time zone 'UTC')::date d) t`,
          )
        ).rows;
        const { day, today } = clock;
        const generation = crypto.randomUUID(),
          sealId = crypto.randomUUID();
        await storeMeta(tx, {
          analytics_epoch: "1",
          analytics_start_day: day,
          breakdowns_start_day: day,
          breakdowns_publish_enabled: "true",
          analytics_do_generation_id: generation,
          analytics_do_object_id_hex: "pin",
        });
        await tx.insert(analyticsFlushProgress).values({
          day,
          sealId,
          generationId: generation,
          expectedCounterRows: 1,
          expectedHllRows: 1,
          countersDone: true,
          hllDone: true,
          ingestSlotsLo: 256n,
        });
        await stagePage(tx, day, sealId, "counters", [
          {
            class: "doco_headlines",
            subject_type: "site",
            subject_id: "",
            metric: "reads",
            bucket: "",
            n: 3,
          },
        ]);
        await stagePage(tx, day, sealId, "hll", [
          { scope: "site", subject_id: "", key_id: "key", sketch: new Uint8Array([1, 0, 0, 1]) },
        ]);
        // Include a second generation's failure run to catch cross-generation leakage.
        await tx.execute(
          statement`insert into analytics_canary_failures(day,slot_index,do_generation_id,outcome) select ${day},i,${outage ? generation : "other"},'disabled' from generate_series(0,7) i`,
        );
        await pruneAnalyticsDays(tx, today);
        await pruneAnalyticsDays(tx, today);
        expect(
          (await tx.execute(statement`select * from analytics_canary_failures`)).rows,
        ).toHaveLength(age > 90 ? 0 : 8);
        const publish = await prepareSettlement(tx, {
          day,
          first: day,
          epoch: "1",
          generation,
          pin: "pin",
        });
        return async () => {
          await publish();
          const [row] = (
            await tx.execute(statement`select status,failed_slots,
            (select count(*)::int from analytics_uniques_daily) sketches,
            (select count(*)::int from analytics_counters_daily) counters,
            (select sum(n)::int from analytics_totals) totals,
            (select sum(reads)::int from analytics_uniques_yearly) reads,
            (select round(hll_cardinality(sketch))::int from analytics_uniques_yearly) readers
            from analytics_days`)
          ).rows;
          expect(row).toEqual({
            status: outage ? "lost" : "settled",
            failed_slots: outage ? 8 : 0,
            sketches: age > 90 ? 0 : 1,
            counters: outage || age > 395 ? 0 : 1,
            totals: outage ? null : 3,
            reads: outage ? null : 3,
            readers: outage ? null : 1,
          });
          throw rollback;
        };
      });
    } catch (error) {
      if (error === rollback) return;
      throw error;
    }
    throw Error("Expected fixture rollback");
  }, 30000);
}

async function withRecoveryFixture(run: (tx: Tx) => Promise<void>): Promise<void> {
  const rollback = Error("rollback recovery fixture");
  try {
    await withBoundedAnalyticsTx(target, async (tx) => {
      for (const table of [
        "meta",
        "analytics_flush_progress",
        "analytics_flush_counters_stage",
        "analytics_flush_hll_stage",
        "analytics_days",
        "analytics_recovery_ops",
      ]) {
        await tx.execute(
          statement.raw(
            "create temp table " +
              table +
              " (like public." +
              table +
              " including all) on commit drop",
          ),
        );
      }
      await run(tx);
      throw rollback;
    });
  } catch (error) {
    if (error === rollback) return;
    throw error;
  }
  throw Error("Expected fixture rollback");
}

test("completion rechecks the activation floor under lock and replays one epoch", async () => {
  await withRecoveryFixture(async (tx) => {
    const pin = "c".repeat(64),
      opId = crypto.randomUUID(),
      activation = "2089-06-08";
    await storeMeta(tx, {
      analytics_epoch: "1",
      analytics_do_object_id_hex: pin,
      analytics_recovery_hold: opId,
      analytics_start_day: activation,
    });
    await tx.insert(analyticsRecoveryOps).values({
      opId,
      status: "held",
      startDay: "2089-06-03",
      capturedEpoch: 1,
      doObjectIdHex: pin,
    });
    expect(await readCompletion(tx, opId, pin)).toEqual({ minimum: activation });
    const saved = {
      opId,
      generationId: "next",
      completedAt: "2089-06-02T23:59:59Z",
      ingestStartDay: activation,
      status: "completed" as const,
    };
    const stale = await applyCompletion(tx, await metadata(tx), opId, pin, {
      ...saved,
      ingestStartDay: "2089-06-03",
    }).catch((error: unknown) => error);
    expect(stale).toMatchObject({ code: "invalid_start_day", status: 409 });
    expect(await metadata(tx)).toMatchObject({
      analytics_recovery_hold: opId,
      analytics_epoch: "1",
    });
    for (let i = 0; i < 2; i++) {
      expect(await applyCompletion(tx, await metadata(tx), opId, pin, saved)).toMatchObject({
        status: "completed",
        startDay: activation,
        appliedEpoch: 2,
      });
    }
    expect(await metadata(tx)).toMatchObject({
      analytics_epoch: "2",
      analytics_start_day: activation,
      analytics_generation_start_day: activation,
    });
    expect((await tx.execute(statement`select * from pg_temp.analytics_days`)).rows).toHaveLength(
      0,
    );
  });
}, 30000);

test("a second recovery preserves lost days and the first settleable day", async () => {
  await withRecoveryFixture(async (tx) => {
    const pin = "d".repeat(64),
      activation = "2025-06-02",
      restart = "2025-06-15";
    await storeMeta(tx, {
      analytics_epoch: "1",
      analytics_do_object_id_hex: pin,
      analytics_start_day: activation,
      analytics_generation_start_day: activation,
    });
    for (const epoch of [1, 2]) {
      const opId = crypto.randomUUID();
      await storeMeta(tx, { analytics_recovery_hold: opId });
      await tx.insert(analyticsRecoveryOps).values({
        opId,
        status: "held",
        startDay: epoch === 1 ? restart : "2025-06-04",
        capturedEpoch: epoch,
        doObjectIdHex: pin,
      });
      const saved = {
        status: "completed" as const,
        opId,
        generationId: crypto.randomUUID(),
        ingestStartDay: restart,
        completedAt: epoch === 1 ? "2025-06-02T12:00:00Z" : "2025-06-03T12:00:00Z",
      };
      expect(await readCompletion(tx, opId, pin)).toEqual({ minimum: restart });
      if (epoch === 2) {
        const stale = await applyCompletion(tx, await metadata(tx), opId, pin, {
          ...saved,
          ingestStartDay: "2025-06-04",
        }).catch((error: unknown) => error);
        expect(stale).toMatchObject({ code: "invalid_start_day", status: 409 });
        expect(await metadata(tx)).toMatchObject({
          analytics_recovery_hold: opId,
          analytics_epoch: "2",
          analytics_generation_start_day: restart,
        });
      }
      for (let i = 0; i < 2; i++) {
        expect(await applyCompletion(tx, await metadata(tx), opId, pin, saved)).toMatchObject({
          status: "completed",
          startDay: restart,
          appliedEpoch: epoch + 1,
        });
      }
      expect(await metadata(tx)).toMatchObject({
        analytics_epoch: String(epoch + 1),
        analytics_start_day: activation,
        analytics_generation_start_day: restart,
      });
      expect(await frontier(tx, activation)).toBe(restart);
      expect(
        (
          await tx.execute(
            statement`select count(*)::int as lost from pg_temp.analytics_days where status='lost' and do_acked`,
          )
        ).rows[0].lost,
      ).toBe(13);
    }
  });
}, 30000);

test("a healthy staged day publishes a changed cohort once without daily buckets", async () => {
  const rollback = Error("rollback");
  try {
    await withBoundedPromotion(target, async (tx) => {
      const day = "2088-03-02",
        generationId = crypto.randomUUID(),
        sealId = crypto.randomUUID();
      await storeMeta(tx, {
        analytics_start_day: day,
        analytics_epoch: "1",
        analytics_do_generation_id: generationId,
        analytics_do_object_id_hex: "pin",
        breakdowns_start_day: day,
        breakdowns_publish_enabled: "true",
      });
      await tx.insert(analyticsFlushProgress).values({
        day,
        sealId,
        generationId,
        expectedCounterRows: 1,
        expectedHllRows: 2,
        expectedBreakdownRows: 4,
        countersDone: true,
        hllDone: true,
        canarySlotsLo: (1n << 48n) - 1n,
        canarySlotsHi: (1n << 48n) - 1n,
      });
      const item = { subject_type: "site", subject_id: "", metric: "reads", bucket: "", n: 100 };
      await stagePage(tx, day, sealId, "counters", [{ ...item, class: "doco_headlines" }]);
      const sketch = new Uint8Array([1, ...Array.from({ length: 60 }, (_, i) => [0, i, 1]).flat()]);
      await stagePage(
        tx,
        day,
        sealId,
        "hll",
        ["site", "site_leave"].map((scope) => ({
          scope,
          subject_id: "",
          key_id: generationId,
          sketch,
        })),
      );
      // Interleave two metrics that share the same contributor sketch.
      const rows = [
        ["scroll_depth", "0-25"],
        ["read_time", "1-3m"],
        ["scroll_depth", "75-100"],
        ["read_time", "3-10m"],
      ].map(([metric, bucket]) => ({
        ...item,
        class: "doco_breakdowns",
        metric,
        bucket,
        n: 50,
      }));
      const finalize = await prepareSettlement(
        tx,
        { day, first: day, epoch: "1", generation: generationId, pin: "pin" },
        { seal: sealId, rows },
      );
      return async () => {
        expect(await finalize()).toBeDefined();
        const result = await tx.execute(
          statement`select metric,published_as_of_day::text as day,cohort_events::int events,published_json payload,(select count(*)::int from analytics_counters_daily where day=${day} and metric in ('scroll_depth','read_time')) buckets from analytics_breakdown_snapshots where subject_type='site' and metric in ('scroll_depth','read_time') order by metric`,
        );
        expect(result.rows).toEqual([
          {
            metric: "read_time",
            day,
            events: 0,
            buckets: 0,
            payload: {
              buckets: [
                { key: "1-3m", count: 50 },
                { key: "3-10m", count: 25 },
              ],
              other: null,
            },
          },
          {
            metric: "scroll_depth",
            day,
            events: 0,
            buckets: 0,
            payload: {
              buckets: [
                { key: "0-25", count: 50 },
                { key: "75-100", count: 25 },
              ],
              other: null,
            },
          },
        ]);
        throw rollback;
      };
    });
  } catch (e) {
    if (e === rollback) return;
    throw e;
  }
}, 30000);
test("public analytics reads the disabled site and rejects unknown subjects in one snapshot", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { createRequestDb, runWithDb } = await import("../../src/lib/server/db");
  const { readSubjectStats } = await import("../../src/lib/server/analytics/public");
  const h = createRequestDb(getVerifiedTestDatabaseUrl);
  try {
    await runWithDb(h.db, async () => {
      const site = await readSubjectStats("site");
      expect(site?.dailySeries).toHaveLength(90);
      expect(site?.dailySeries.every((day) => day.uniqueReaders === null)).toBe(true);
      expect(site?.asOfDay).toBeNull();
      expect(site?.totals.status).toBe("no_settled_days");
      expect(await readSubjectStats("project", crypto.randomUUID())).toBeNull();
      expect(await readSubjectStats("doco", crypto.randomUUID())).toBeNull();
    });
  } finally {
    await h.close();
  }
}, 30000);

import { Local } from "../../src/lib/server/analytics/accumulator/local-fixture";
import { Accumulator } from "../../src/lib/server/analytics/accumulator/core";
import { browserBatch } from "../../src/lib/server/analytics/events";
import { signAnalyticsToken } from "../../src/lib/server/analytics-token";
import { dayAt, plusDays } from "../../src/lib/server/analytics/accumulator/storage";

test("signed events through SQLite seal, Neon staging, publication, export and ack", async () => {
  const day = dayAt(Date.now() - 2 * 86400000),
    first = Date.parse(day);
  let now = first - 86400000;
  const storage = new Local(),
    core = new Accumulator(storage, "pin", undefined, () => now);
  const generation = String(core.getStatus().generationId);
  expect(core.activate(day, generation, first).status).toBe("activated");
  const keys = { ANALYTICS_TOKEN_SECRET: "fixture" };
  const token = signAnalyticsToken(
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    keys,
  );
  for (let i = 0; i < 96; i++) {
    now = first + i * 900000;
    const batch = browserBatch(
      [
        { type: "view", token, referrer: i % 2 ? "direct" : "social" },
        { type: "read", token },
        { type: "leave", token, scroll: i % 2 ? "0-25" : "75-100", time: "1-3m" },
      ],
      keys,
      "v4:192.0.2." + String(i + 1),
    );
    if (!batch) throw Error("invalid fixture");
    expect((await core.fold({ ...batch, rpcExpiresAtMs: now + 5000 })).status).toBe("recorded");
  }
  now = first + 90000000;
  const seal = core.sealDay(day, generation, plusDays(day, -14), now);
  if (seal.status !== "sealed") throw Error("unsealed");
  const { sealId } = seal;
  const page = (kind: "counters" | "breakdowns" | "hll"): Row[] => {
    const p = core.readPage(day, generation, sealId, kind, null);
    if (p.status !== "page" || p.cursor) throw Error("unexpected page");
    return p.rows;
  };
  const fixture = "analytics_integrated_" + crypto.randomUUID().replaceAll("-", "");
  const tables = [
    "meta",
    "analytics_days",
    "analytics_canary_failures",
    "analytics_flush_progress",
    "analytics_flush_counters_stage",
    "analytics_flush_hll_stage",
    "analytics_totals",
    "analytics_counters_daily",
    "analytics_years",
    "analytics_uniques_daily",
    "analytics_uniques_yearly",
    "analytics_breakdown_snapshots",
    "analytics_dominance_bounds",
  ];
  const use = async (tx: Tx): Promise<void> => {
    await tx.execute(statement.raw("SET LOCAL search_path TO " + fixture + ", public"));
  };
  await withBoundedAnalyticsTx(target, async (tx) => {
    await tx.execute(statement.raw("create schema " + fixture));
    for (const name of tables)
      await tx.execute(
        statement.raw(
          "create table " + fixture + "." + name + " (like public." + name + " including all)",
        ),
      );
    await use(tx);
    await storeMeta(tx, {
      analytics_epoch: "1",
      analytics_start_day: day,
      analytics_generation_start_day: day,
      analytics_do_generation_id: generation,
      analytics_do_object_id_hex: "pin",
      breakdowns_publish_enabled: "true",
      breakdowns_start_day: day,
    });
    await tx.insert(analyticsFlushProgress).values({
      day,
      generationId: generation,
      sealId,
      countersDone: true,
      hllDone: true,
      expectedCounterRows: seal.expectedCounterRows,
      expectedHllRows: seal.expectedHllRows,
      expectedBreakdownRows: seal.expectedBreakdownRows,
      ingestSlotsLo: BigInt(seal.ingestSlotsLo),
      ingestSlotsHi: BigInt(seal.ingestSlotsHi),
      browserIngestSlotsLo: BigInt(seal.browserIngestSlotsLo),
      browserIngestSlotsHi: BigInt(seal.browserIngestSlotsHi),
    });
    for (const kind of ["counters", "hll"] as const)
      await stagePage(tx, day, sealId, kind, page(kind));
  });
  try {
    const published = await withBoundedPromotion(target, async (tx) => {
      await use(tx);
      return prepareSettlement(
        tx,
        { day, first: day, epoch: "1", generation, pin: "pin" },
        { seal: sealId, rows: page("breakdowns") },
      );
    });
    expect(published?.sealId).toBe(sealId);
    expect(core.ackFlushedDay(day, generation, sealId, now).status).toBe("acked");
    expect(core.ackFlushedDay(day, generation, sealId, now).status).toBe("already_acked");
    void mock.module("$env/dynamic/private", () => ({ env: {} }));
    const { exportData } = await import("../../src/lib/server/analytics/export");
    await withBoundedAnalyticsTx(target, async (tx) => {
      await use(tx);
      const rows = await tx.execute(
        statement`select subject_type,metric,n::int from analytics_counters_daily where day=${day} order by metric`,
      );
      expect(rows.rows).toEqual([
        { subject_type: "site", metric: "page_views", n: 96 },
        { subject_type: "site", metric: "reads", n: 96 },
      ]);
      const published = await tx.execute(
        statement`select metric from analytics_breakdown_snapshots where published_json is not null order by metric`,
      );
      expect(published.rows).toEqual([{ metric: "referrer_category" }, { metric: "scroll_depth" }]);
      await storeMeta(tx, { breakdowns_start_day: plusDays(day, -16) });
      const payload = await exportData(tx, day);
      expect(payload).toContain("page_views");
      for (const excluded of ["sketch", "scroll_depth", "referrer_category", "192.0.2"])
        expect(payload).not.toContain(excluded);
    });
  } finally {
    storage.sql.close();
    await withBoundedAnalyticsTx(target, async (tx) => {
      await tx.execute(
        statement.raw("drop table " + tables.map((name) => fixture + "." + name).join(",")),
      );
      await tx.execute(statement.raw("drop schema " + fixture + " restrict"));
    });
  }
}, 60000);

test("the doco evidence panel counts active votes and never returns identities", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { evidenceQuery } = await import("../../src/lib/server/analytics/public");
  await withBoundedAnalyticsTx(target, async (tx) => {
    const doco = crypto.randomUUID(),
      version = crypto.randomUUID(),
      voter = crypto.randomUUID();
    await tx.execute(
      statement.raw(
        "create temp table docos (id uuid,latest_published_version_id uuid) on commit drop",
      ),
    );
    await tx.execute(
      statement.raw(
        "create temp table versions (id uuid,doco_id uuid,title text, version_number int,version_tag text,published_at timestamptz,verification_score int) on commit drop",
      ),
    );
    await tx.execute(
      statement.raw(
        "create temp table stamps (id int,version_id uuid,voter_user_id uuid,created_at int,source text,outcome text,retracts_stamp_id int) on commit drop",
      ),
    );
    await tx.execute(statement`insert into pg_temp.docos values(${doco},${version})`);
    await tx.execute(
      statement`insert into pg_temp.versions values(${version},${doco},'Example',3,'v3','2026-01-01 02:00Z',742)`,
    );
    await tx.execute(statement`insert into pg_temp.stamps values
      (1,${version},${voter},1,'human','worked',null),
      (2,${version},${voter},2,'human','didnt_work',null),
      (3,${version},${voter},3,'human','worked',2),
      (4,${version},null,4,'anonymous','didnt_work',null),
      (5,${version},null,5,'anonymous','didnt_work',4),
      (6,${version},null,6,'anonymous','worked',null),
      (7,${version},null,7,'agent_executed','worked_with_caveats',null)`);
    const { rows } = await tx.execute(evidenceQuery(doco));
    expect(rows).toEqual([
      {
        versionId: version,
        versionNumber: 3,
        versionTag: "v3",
        publishedDay: "2026-01-01",
        title: "Example",
        score: 742,
        totalStamps: 2,
        agent: 1,
        worked: 1,
        caveats: 1,
        failed: 0,
      },
    ]);
  });
}, 30000);

async function promotionFixture(tx: Tx): Promise<void> {
  for (const name of [
    "analytics_counters_daily",
    "analytics_totals",
    "analytics_flush_counters_stage",
    "analytics_uniques_daily",
    "analytics_uniques_yearly",
    "analytics_years",
    "analytics_flush_hll_stage",
  ])
    await tx.execute(
      statement.raw(
        "create temp table " + name + " (like public." + name + " including all) on commit drop",
      ),
    );
  for (const query of [
    "create temp table projects(id int) on commit drop",
    "create temp table git_sources(id int,project_id int) on commit drop",
    "create temp table docos(id int,project_id int,git_source_id int,latest_published_version_id int,path_in_source text) on commit drop",
    "create temp table versions(id int,doco_id int) on commit drop",
    "insert into pg_temp.projects values(1)",
    "insert into pg_temp.git_sources values(1,1)",
    "insert into pg_temp.docos values(1,1,1,1,'d')",
    "insert into pg_temp.versions values(1,1),(2,1),(3,99)",
  ])
    await tx.execute(statement.raw(query));
}

test("promotion freezes only versions counted in this seal, including historical versions", async () => {
  await withBoundedAnalyticsTx(target, async (tx) => {
    await promotionFixture(tx);
    await tx.execute(statement`insert into pg_temp.versions values (4,1),(5,1)`);
    const day = "2026-10-01";
    const row = {
      class: "doco_versions",
      subject_type: "doco_version",
      subject_id: "2",
      metric: "reads",
      bucket: "",
      n: 25,
    };
    await stagePage(tx, day, "demo", "counters", [
      row,
      { ...row, metric: "page_views" },
      { ...row, subject_id: "3" },
    ]);
    await stagePage(tx, day, "other", "counters", [{ ...row, subject_id: "4" }]);
    await stagePage(tx, "2026-10-02", "demo", "counters", [{ ...row, subject_id: "5" }]);
    await promote(tx, day, "demo", null);
    const eligible = await tx.execute(
      statement`select id from pg_temp.analytics_eligible where kind='doco_version' order by id`,
    );
    expect(eligible.rows).toEqual([{ id: "2" }]);
    const totals = await tx.execute(
      statement`select subject_id,metric,n::int from pg_temp.analytics_totals order by metric`,
    );
    expect(totals.rows).toEqual([
      { subject_id: "2", metric: "page_views", n: 25 },
      { subject_id: "2", metric: "reads", n: 25 },
    ]);
  });
}, 30000);

for (const existing of [false, true]) {
  test(`duplicate version owners abort promotion with existing total=${String(existing)}`, async () => {
    await withBoundedAnalyticsTx(target, async (tx) => {
      await promotionFixture(tx);
      if (existing)
        await tx.execute(statement`insert into pg_temp.analytics_totals(subject_type,subject_id,metric,bucket,n)
        values ('doco_version','1','reads','',12)`);
      const row = {
        subject_type: "doco_version",
        subject_id: "1",
        metric: "reads",
        bucket: "",
        n: 25,
      };
      await stagePage(tx, "2026-10-01", "demo", "counters", [
        { ...row, class: "doco_versions" },
        { ...row, class: "doco_headlines" },
      ]);
      await tx.execute(statement`savepoint before_promotion`);
      const error: unknown = await promote(tx, "2026-10-01", "demo", null).catch(
        (err: unknown) => err,
      );
      expect(error).toMatchObject({ cause: { code: "21000" } });
      await tx.execute(statement`rollback to savepoint before_promotion`);
      const result = await tx.execute(statement`select
        (select count(*)::int from pg_temp.analytics_counters_daily) daily,
        (select coalesce(sum(n),0)::int from pg_temp.analytics_totals) total`);
      expect(result.rows).toEqual([{ daily: 0, total: existing ? 12 : 0 }]);
    });
  }, 30000);
}

test("mixed reader keys preserve the prior yearly sketch while adding reads", async () => {
  await withBoundedAnalyticsTx(target, async (tx) => {
    await promotionFixture(tx);
    await tx.execute(
      statement`insert into pg_temp.analytics_years(year,key_id) values(2026,'first')`,
    );
    await tx.execute(statement`insert into pg_temp.analytics_uniques_yearly(scope,subject_id,year,sketch,reads)
      values ('doco','1',2026,hll_add(hll_empty(11,5,0,1),hll_hash_integer(1)),10)`);
    await tx.execute(statement`insert into pg_temp.analytics_flush_hll_stage(day,seal_id,scope,subject_id,key_id,sketch)
      values ('2026-10-01','demo','doco','1','second',hll_add(hll_empty(11,5,0,1),hll_hash_integer(2))),
       ('2026-10-01','demo','site','','first',hll_add(hll_empty(11,5,0,1),hll_hash_integer(3)))`);
    await stagePage(tx, "2026-10-01", "demo", "counters", [
      {
        class: "doco_headlines",
        subject_type: "doco",
        subject_id: "1",
        metric: "reads",
        bucket: "",
        n: 7,
      },
    ]);
    await promote(tx, "2026-10-01", "demo", "mixed");
    const result = await tx.execute(statement`select continuity_broken,reads::int,
      sketch::text=hll_add(hll_empty(11,5,0,1),hll_hash_integer(1))::text as preserved
      from pg_temp.analytics_uniques_yearly join pg_temp.analytics_years using(year)`);
    expect(result.rows).toEqual([{ continuity_broken: true, reads: 17, preserved: true }]);
  });
}, 30000);

test("version activity combines action buckets, respects the daily floor and stays out of annual readers", async () => {
  await withBoundedAnalyticsTx(target, async (tx) => {
    const day = "2026-10-01";
    await promotionFixture(tx);
    // A day with reads but no reader sketch must preserve the prior estimate.
    await tx.execute(statement`insert into pg_temp.analytics_uniques_yearly
      (scope,subject_id,year,sketch_version,sketch,reads)
      select 'doco','1',y,v,hll_add(hll_empty(11,5,0,1),hll_hash_integer(1)),10
      from (values (2025,1),(2026,1),(2026,2)) as prior(y,v)`);
    await tx.execute(statement`insert into pg_temp.analytics_totals(subject_type,subject_id,metric,bucket,n)
      values ('doco_version','2','reads','',10)`);
    const version = {
      class: "doco_versions",
      subject_type: "doco_version",
      subject_id: "1",
      metric: "reads",
      bucket: "",
      n: 25,
    };
    await stagePage(tx, day, "demo", "counters", [
      version,
      { ...version, subject_id: "2", n: 24 },
      { ...version, subject_id: "3" },
      { ...version, metric: "actions", bucket: "code_copy", n: 17 },
      { ...version, metric: "actions", bucket: "raw_view", n: 8 },
      { ...version, class: "doco_headlines", subject_type: "doco", n: 49 },
    ]);
    await promote(tx, day, "demo", null);
    const rows = await tx.execute(
      statement`select subject_id,metric,bucket,n::int from pg_temp.analytics_counters_daily where subject_type='doco_version' order by metric`,
    );
    expect(rows.rows).toEqual([
      { subject_id: "1", metric: "actions", bucket: "", n: 25 },
      { subject_id: "1", metric: "reads", bucket: "", n: 25 },
    ]);
    const yearly = await tx.execute(
      statement`select scope,year,sketch_version,reads::int,round(hll_cardinality(sketch))::int as readers
        from pg_temp.analytics_uniques_yearly order by year,sketch_version`,
    );
    expect(yearly.rows).toEqual([
      { scope: "doco", year: 2025, sketch_version: 1, reads: 10, readers: 1 },
      { scope: "doco", year: 2026, sketch_version: 1, reads: 59, readers: 1 },
      { scope: "doco", year: 2026, sketch_version: 2, reads: 10, readers: 1 },
    ]);
    const lifetime = await tx.execute(
      statement`select n::int from pg_temp.analytics_totals where subject_type='doco_version' and subject_id='2'`,
    );
    expect(lifetime.rows).toEqual([{ n: 34 }]);
  });
}, 30000);

test("rolling readers recover independently of a broken annual key history", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const database = await import("../../src/lib/server/db");
  const { readSubjectStats } = await import("../../src/lib/server/analytics/public");
  await withBoundedAnalyticsTx(target, async (tx) => {
    await tx.execute(
      statement`create temp table meta(like public.meta including all) on commit drop`,
    );
    await storeMeta(tx, { analytics_start_day: "2024-06-01" });
    await tx.execute(statement`create temp table analytics_years on commit drop as
      select 2024 as year, true as continuity_broken`);
    await tx.execute(statement`create temp table analytics_days on commit drop as
      select date '2024-06-01'+i as day, 'settled' as status, '{}'::text[] as degraded_classes,
      0 as unverified_slots, 0 as failed_slots, case when i<20 then 'before' else 'after' end as sketch_key_id
      from generate_series(0,29) i`);
    await tx.execute(statement`create temp table analytics_uniques_daily on commit drop as
      select day,'site' as scope,'' as subject_id,1 as sketch_version,sketch_key_id as key_id,
      hll_add_agg(hll_hash_integer(i),11,5,0,1) as sketch
      from analytics_days cross join generate_series(1,70) i group by day,sketch_key_id`);
    await tx.execute(statement`create temp table analytics_counters_daily on commit drop as
      select day,'site' as subject_type,'' as subject_id,'reads' as metric,'' as bucket,100 as n from analytics_days`);
    const batch = spyOn(database, "executeHttpBatch").mockImplementation(async (queries) =>
      Promise.all(queries.map(async (q) => (await tx.execute(q)).rows)),
    );
    try {
      const stats = await readSubjectStats("site");
      const broken = { status: "unavailable", reason: "key_continuity_lost" } as const;
      expect(stats?.uniques.byYear).toEqual([{ year: 2024, result: broken }]);
      expect(stats?.uniques.windows[90]).toEqual(broken);
      expect(stats?.uniques.windows[30]).toEqual(broken);
      expect(stats?.uniques.windows[7]).toMatchObject({
        status: "published",
        effectiveWindowDays: 7,
        incomplete: false,
      });
    } finally {
      batch.mockRestore();
    }
  });
}, 30000);

test("Pango gaps follow the last observation even when traffic never started", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const database = await import("../../src/lib/server/db");
  const { readSubjectStats } = await import("../../src/lib/server/analytics/public");
  await withBoundedAnalyticsTx(target, async (tx) => {
    await tx.execute(
      statement`create temp table meta(like public.meta including all) on commit drop`,
    );
    await tx.execute(
      statement`create temp table pango_observation_days(day date primary key) on commit drop`,
    );
    await storeMeta(tx, { pango_history_last_day: "2024-12-03" });
    await tx.execute(
      statement`insert into pango_observation_days values('2024-12-01'),('2024-12-03')`,
    );
    const batch = spyOn(database, "executeHttpBatch").mockImplementation(async (queries) => {
      const rows = await Promise.all(queries.map(async (q) => (await tx.execute(q)).rows));
      rows[0][0].eligible = true;
      return rows;
    });
    try {
      expect((await readSubjectStats("doco", crypto.randomUUID()))?.pangoHistory).toMatchObject({
        observedThroughDay: "2024-12-03",
        missingDays: ["2024-12-02"],
      });
    } finally {
      batch.mockRestore();
    }
  });
}, 30000);

test("exports allow a withdrawal after day 90 without resurrecting expired data", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { exportData } = await import("../../src/lib/server/analytics/export");
  const revision = crypto.randomUUID();
  await withBoundedAnalyticsTx(target, async (tx) => {
    await tx.execute(
      statement`create temp table meta(like public.meta including all) on commit drop`,
    );
    await tx.execute(
      statement`create temp table analytics_days (like public.analytics_days including defaults) on commit drop`,
    );
    const {
      rows: [{ day }],
    } = await tx.execute<{ day: string }>(
      statement`select ((now() at time zone 'UTC')::date-90)::text as day`,
    );
    const expired = plusDays(day, -1);
    await storeMeta(tx, { breakdowns_start_day: expired });
    await tx.execute(statement`insert into analytics_days(day,status) values(${day},'lost')`);
    expect(JSON.parse(await exportData(tx, day))).toMatchObject({
      day,
      coverage: { status: "lost" },
    });
    expect(await exportData(tx, expired).catch((e: unknown) => e)).toMatchObject({
      code: "day_unavailable",
    });
    expect(JSON.parse(await exportData(tx, expired, revision))).toEqual({
      schemaVersion: 1,
      license: "CC0-1.0",
      day: expired,
      revision,
      withdrawn: true,
      counters: [],
      pangoHistory: [],
    });
    expect(JSON.parse(await exportData(tx, day, revision))).toMatchObject({ day, revision });
    await tx.execute(
      statement`create temp table analytics_flush_progress (wipe_confirmed boolean) on commit drop`,
    );
    await tx.execute(statement`insert into analytics_flush_progress values(true)`);
    expect(await exportData(tx, day).catch((e: unknown) => e)).toMatchObject({
      code: "day_unavailable",
    });
    await tx.execute(statement`delete from analytics_flush_progress`);
    await storeMeta(tx, { analytics_wipe_paused: "true" });
    expect(await exportData(tx, expired, revision).catch((e: unknown) => e)).toMatchObject({
      code: "day_unavailable",
    });
  });
}, 30000);

test("only the canonical sibling owns the full stats link for a pinned version", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { runWithDb } = await import("../../src/lib/server/db");
  const { statsOwner } = await import("../../src/lib/server/analytics/routes");
  await withBoundedAnalyticsTx(target, async (tx) =>
    runWithDb(tx, async () => {
      const source = crypto.randomUUID(),
        older = crypto.randomUUID(),
        live = crypto.randomUUID();
      await tx.execute(
        statement`create temp table orgs on commit drop as select gen_random_uuid() as id, 'org'::text as slug,null::text as display_name,gen_random_uuid() as admin_user_id`,
      );
      await tx.execute(
        statement`create temp table projects on commit drop as select gen_random_uuid() as id, id as owner_org_id, 'project'::text as slug,null::text as display_name from orgs`,
      );
      await tx.execute(
        statement`create temp table git_sources on commit drop as select ${source}::uuid as id,id as project_id,'docs'::text as subpath,''::text as repo_url,'main'::text as default_branch from projects`,
      );
      await tx.execute(
        statement`create temp table docos(id uuid, git_source_id uuid, path_in_source text, deleted_at timestamptz, latest_published_version_id uuid) on commit drop`,
      );
      const lookup = async (): Promise<unknown> => {
        const response = await statsOwner({
          params: { org: "org", project: "project", path: "guide" },
          url: new URL("https://app.invalid/api/stats/owner/org/project/guide"),
        } as import("@sveltejs/kit").RequestEvent);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        return response.ok ? response.json() : response.status;
      };
      await tx.execute(
        statement`insert into docos values(${older},${source},'docs/guide.md',null,gen_random_uuid())`,
      );
      const cached = await lookup();
      expect(cached).toEqual({ docoId: older });
      await tx.execute(statement`update docos set deleted_at=now() where id=${older}`);
      await tx.execute(
        statement`insert into docos values(${live},${source},'docs/guide.mdx',null,gen_random_uuid())`,
      );
      expect(await lookup()).toEqual({ docoId: live });
      await tx.execute(
        statement`update docos set latest_published_version_id=null where id=${live}`,
      );
      expect(await lookup()).toBe(404);
    }),
  );
}, 30000);

test("bootstrap recognizes the owned migration sequence with either search path", async () => {
  await withBoundedAnalyticsTx(target, async (tx) => {
    for (const searchPath of ["public", "public,drizzle"]) {
      await tx.execute(statement.raw("SET LOCAL search_path TO " + searchPath));
      const result = await tx.execute(statement`select current_schema() as schema,
     ${statement.raw(journalSequenceDefault)} as matches
     from pg_attrdef cross join pg_class s
     where adrelid='drizzle.__drizzle_migrations'::regclass and adnum=1
     and s.oid='drizzle.__drizzle_migrations_id_seq'::regclass`);
      expect(result.rows).toEqual([{ schema: "public", matches: true }]);
    }
  });
}, 30000);

for (const scenario of ["settled", "lost", "pruned", "hold", "headlines-only"] as const) {
  test(
    "post-stage wipe and acknowledgement transaction: " + scenario,
    async () => {
      const rollback = new Error("rollback");
      const day = "2087-04-04",
        generation = crypto.randomUUID(),
        seal = crypto.randomUUID();
      const wiped = scenario !== "pruned";
      const failure = {
        seal,
        rows: null,
        reason: wiped ? ("generation_mismatch" as const) : ("pruned_expired" as const),
      };
      let finalized = false;
      try {
        await withBoundedPromotion(target, async (tx) => {
          await storeMeta(tx, {
            analytics_epoch: "1",
            analytics_start_day: day,
            breakdowns_start_day: day,
            breakdowns_publish_enabled: "true",
            analytics_do_generation_id: generation,
            analytics_do_object_id_hex: "pin",
          });
          await tx.insert(analyticsFlushProgress).values({
            day,
            generationId: generation,
            sealId: seal,
            expectedCounterRows: 1,
            expectedHllRows: 0,
            expectedBreakdownRows: scenario === "headlines-only" ? 0 : 1,
            countersDone: true,
            hllDone: true,
            canarySlotsLo: (1n << 48n) - 1n,
            canarySlotsHi: (1n << 40n) - 1n,
          });
          await stagePage(tx, day, seal, "counters", [
            {
              class: "doco_headlines",
              subject_type: "site",
              subject_id: "",
              metric: "reads",
              bucket: "",
              n: 50,
            },
          ]);
          if (scenario === "lost")
            await tx.execute(
              statement`insert into analytics_canary_failures(day,slot_index,do_generation_id,outcome) select ${day}::date,i,${generation},'disabled' from generate_series(88,95) i`,
            );
          const candidate = { day, first: day, generation, pin: "pin", epoch: "1" };
          if (scenario === "headlines-only")
            expect(await confirmWipe(tx, candidate)).toBe("staged");
          const publish = await prepareSettlement(tx, candidate, failure);
          if (scenario === "hold") await storeMeta(tx, { analytics_recovery_hold: "active" });
          return async () => {
            finalized = true;
            await publish();
            const { rows } =
              await tx.execute(statement`select status,do_acked,applied_to_totals, to_json(degraded_classes) flags,
       (select value from meta where key='analytics_wipe_paused') paused,
       (select count(*)::int from analytics_flush_progress where day=${day}) stages
       from analytics_days where day=${day}`);
            expect(rows).toEqual([
              {
                status: scenario === "lost" ? "lost" : "settled",
                do_acked: wiped,
                applied_to_totals: scenario !== "lost",
                flags:
                  scenario === "lost"
                    ? ["partial_ingest_outage"]
                    : scenario === "headlines-only"
                      ? ["ingest_unverified"]
                      : ["ingest_unverified", "breakdowns_pruned_before_commit"],
                paused: wiped ? "true" : null,
                stages: 0,
              },
            ]);
            throw rollback;
          };
        });
      } catch (e) {
        expect(finalized).toBe(true);
        if (scenario === "hold") expect(e).toBeInstanceOf(Retry);
        else if (e !== rollback) throw e;
        return;
      }
      throw Error("Expected rollback");
    },
    30000,
  );
}

for (const writer of ["revival", "Mintlify discovery"]) {
  test(
    "stats paths follow a Git root change on " + writer,
    async () => {
      void mock.module("$env/dynamic/private", () => ({ env: {} }));
      const { createRequestDb, runWithDb } = await import("../../src/lib/server/db");
      const { reviveGitProject } = await import("../../src/lib/server/org-admin");
      const { buildPlan } = await import("../../src/lib/sync/run");
      const { SITE_URL } = await import("../../src/lib/site");
      const purge = await import("../../src/lib/sync/cache-purge");
      const flush = spyOn(purge, "purgeCacheUrls").mockResolvedValue(true);
      const handle = createRequestDb(getVerifiedTestDatabaseUrl);
      const projectId = crypto.randomUUID(),
        gitSourceId = crypto.randomUUID();
      const repo = {
        provider: "github" as const,
        repoUrl: "https://example.org/repo",
        defaultBranch: "main",
        subpath: "docs",
      };
      try {
        await handle.db.transaction(async (tx) =>
          runWithDb(tx, async () => {
            await tx.execute(statement`create temp table orgs(id int,slug text) on commit drop`);
            await tx.execute(
              statement`create temp table projects(id uuid,owner_org_id int,slug text,deleted_at timestamptz,display_name text,source_mode text,updated_at timestamptz) on commit drop`,
            );
            await tx.execute(
              statement`create temp table git_sources(like public.git_sources including defaults including indexes) on commit drop`,
            );
            await tx.execute(
              statement`create temp table docos(git_source_id uuid, path_in_source text,latest_published_version_id uuid,deleted_at timestamptz) on commit drop`,
            );
            await tx.execute(statement`insert into orgs values(1,'org')`);
            await tx.execute(
              statement`insert into projects(id,owner_org_id,slug) values(${projectId},1,'proj')`,
            );
            await tx.execute(
              statement`insert into git_sources(id,project_id,provider,repo_url) values(${gitSourceId},${projectId},'github',${repo.repoUrl})`,
            );
            await tx.execute(statement`insert into docos values
      (${gitSourceId},'guide.md',gen_random_uuid(),now()),
      (${gitSourceId},'docs/guide.md',gen_random_uuid(),now()),
      (${gitSourceId},'docs/a.html.mdx',gen_random_uuid(),null),
      (${gitSourceId},'docs/draft.md',null,null),
      (gen_random_uuid(),'docs/other.md',gen_random_uuid(),null)`);
            let keys: string[];
            if (writer === "revival") keys = await reviveGitProject(projectId, null, repo);
            else {
              const ctx = {
                projectId,
                gitSourceId,
                branch: "main",
                orgSlug: "org",
                projectSlug: "proj",
                subpath: null,
                forge: {
                  fetchTree: () =>
                    Promise.resolve({
                      ok: true,
                      value: { sha: "head", tree: [{ type: "blob", path: "docs/docs.json" }] },
                    }),
                  fetchTags: () => Promise.resolve({ ok: true, value: [] }),
                  fetchFile: () => Promise.reject(Error("config unavailable")),
                },
              } as unknown as Parameters<typeof buildPlan>[0];
              const failure = await buildPlan(ctx, null, true).catch((err: unknown) => err);
              expect(failure).toEqual(Error("config unavailable"));
              keys = flush.mock.calls.flatMap(([urls]) => urls);
            }
            expect((await tx.execute(statement`select subpath from git_sources`)).rows).toEqual([
              { subpath: "docs" },
            ]);
            const expected: string[] = [];
            for (const prefix of ["", "/de", "/fr"])
              for (const stem of ["guide", "docs/guide", "a.html", "docs/a.html"]) {
                const html = SITE_URL + prefix + "/stats/org/proj/" + stem;
                expected.push(
                  html,
                  html +
                    (stem.endsWith(".html") ? "" : "/") +
                    "__data.json?x-sveltekit-invalidated=01",
                );
              }
            expect(keys.sort()).toEqual(expected.sort());
            flush.mockClear();
            expect(await reviveGitProject(projectId, null, { ...repo, subpath: "docs/" })).toEqual(
              [],
            );
            expect(flush).not.toHaveBeenCalled();
          }),
        );
      } finally {
        flush.mockRestore();
        await handle.close();
      }
    },
    30000,
  );
}
