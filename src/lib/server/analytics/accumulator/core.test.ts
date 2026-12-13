import { Local } from "./local-fixture";
import { describe, test, expect, spyOn } from "bun:test";
import { Accumulator } from "./core";
import { completionPlan } from "../recovery";
import type { Counter } from "./admission";

const headline: Counter = {
  class: "doco_headlines",
  subjectType: "site",
  subjectId: "",
  metric: "page_views",
  bucket: "",
  n: 1,
};
const search: Counter = { ...headline, class: "search", metric: "search_run" };
const cold = {
  opId: "B",
  expectedGenerationId: null,
  expectedCurrentHoldOpId: null,
  rpcExpiresAtMs: Number.MAX_SAFE_INTEGER,
};
const day = "2026-04-02";
const first = Date.parse(day);
function setup(): { db: Local; core: Accumulator; time: { ms: number }; id: string } {
  const db = new Local(),
    time = { ms: first - 86400000 };
  const core = new Accumulator(db, "pinned", undefined, () => time.ms);
  const id = String(core.getStatus().generationId);
  expect(core.activate(day, id, first).status).toBe("activated");
  time.ms = first;
  return { db, core, time, id };
}

describe("fenced accumulator", () => {
  test("cold fence blocks initialization and all ordinary writes until a bound hold", async () => {
    const db = new Local();
    const core = new Accumulator(db, "pinned", " A ", () => first);
    expect(core.getRecoveryOp("A").saved).toBeNull();
    expect(core.getStatus().generationId).toBeNull();
    expect(
      (await core.fold({ source: "browser", counters: [headline], rpcExpiresAtMs: first })).status,
    ).toBe("recovery_held");
    expect(core.setRecoveryHold(cold).status).toBe("hold_conflict");
    expect(core.activate(day, "wrong", first).status).toBe("recovery_held");
    expect(core.pruneExpiredDays("2026-03-19", day, first).status).toBe("recovery_held");
    expect(db.exec("SELECT * FROM sqlite_master")).toHaveLength(0);
    const holder = new Accumulator(db, "pinned", "B", () => first);
    expect(holder.setRecoveryHold(cold).status).toBe("held");
    expect(holder.completeRecovery("A", day, first).status).toBe("hold_conflict");
    expect(holder.completeRecovery("B", day, first).status).toBe("completed");
  });
  test("second recovery never saves an earlier start and replays after midnight", () => {
    const { core, id, time } = setup();
    const plan = completionPlan(
      "2026-04-03",
      { enabled: "true", start: "2026-04-05", analyticsStart: "2026-04-01", generationStart: day },
      true,
    );
    if (plan.status !== "ready") throw Error("invalid plan");
    expect(core.setRecoveryHold({ ...cold, expectedGenerationId: id }).status).toBe("held");
    expect(core.completeRecovery("B", day, first - 1).status).toBe("rpc_expired");
    const result = core.completeRecovery("B", plan.minimumStartDay, first);
    expect(result).toMatchObject({ status: "completed", ingestStartDay: "2026-04-05" });
    time.ms += 7 * 86400000;
    expect(core.completeRecovery("B", plan.minimumStartDay, time.ms)).toEqual(result);
    expect(core.setRecoveryHold(cold).status).toBe("already_completed");
    expect(core.getStatus().recoveryHoldOpId).toBeNull();
  });
  test("delayed reassert cannot steal the successor hold", () => {
    const { core, id } = setup();
    const input = { ...cold, expectedGenerationId: id };
    expect(core.setRecoveryHold({ ...input, opId: "A" }).status).toBe("held");
    expect(core.setRecoveryHold(input).status).toBe("hold_conflict");
    expect(core.setRecoveryHold({ ...input, expectedCurrentHoldOpId: "A" }).status).toBe("held");
    expect(core.completeRecovery("A", day, first).status).toBe("hold_mismatch");
    expect(core.setRecoveryHold({ ...input, opId: "A" }).status).toBe("hold_conflict");
    expect(core.completeRecovery("B", day, first).status).toBe("completed");
    expect(core.setRecoveryHold({ ...input, opId: "A" }).status).toBe("generation_mismatch");
  });
  test("canary and rejected admission preserve all 96 slots without duplicate writes", async () => {
    const { core, time, db } = setup();
    for (let i = 0; i < 96; i++) {
      time.ms = first + 900000 * i;
      const rpcExpiresAtMs = time.ms,
        canarySlot = { slotDay: day, slotIndex: i };
      expect((await core.fold({ canarySlot, rpcExpiresAtMs })).status).toBe("recorded");
      if (!i) db.exec("UPDATE day_meta SET daily_non_headline_writes=1499744");
      for (const source of ["mcp", "browser"] as const) {
        const event = { source, counters: [search], rpcExpiresAtMs };
        await core.fold(event);
        const before = db.changes();
        await core.fold(event);
        expect(db.changes()).toBe(before);
      }
    }
    const [row] = db.exec("SELECT * FROM day_meta");
    for (const field of ["canary_slots", "ingest_slots", "browser_ingest_slots"])
      for (const part of ["lo", "hi"]) expect(row[field + "_" + part]).toBe(2 ** 48 - 1);
    expect(row.capped_classes).toBe("non_headline_write_budget_exceeded");
    expect(db.exec("SELECT * FROM counters")).toHaveLength(0);
    expect(db.changes()).toBeLessThan(300);
  });
  test("seal pages, immutable retry, CAS ack, no raw network storage", async () => {
    const { core, id, time, db } = setup();
    const event = {
      source: "browser" as const,
      counters: [headline, search],
      addressKey: "v4:192.0.2.4",
      views: [{ scope: "site" as const, subjectId: "" }],
      rpcExpiresAtMs: first,
    };
    await core.fold(event);
    await core.fold(event);
    expect(db.exec("SELECT * FROM day_meta")[0].daily_row_writes).toBe(10);
    const [sketch] = db.exec("SELECT * FROM hll_sketches");
    expect(JSON.stringify(sketch)).not.toContain("192.0.2.4");
    time.ms += 86400000 + 300000;
    const seal = core.sealDay(day, id, "2026-03-20", time.ms);
    if (seal.status !== "sealed") throw Error(seal.status);
    expect(seal.expectedHllRows).toBe(1);
    expect(seal.expectedCounterRows).toBe(2);
    expect(core.sealDay(day, id, "2026-03-20", time.ms)).toEqual(seal);
    const page = core.readPage(day, id, seal.sealId, "counters", null);
    if (page.status !== "page") throw Error(page.status);
    expect(page.rows.map((r) => r.n)).toEqual([2, 2]);
    expect(core.ackFlushedDay(day, id, "wrong", time.ms).status).toBe("seal_mismatch");
    expect(core.ackFlushedDay(day, id, seal.sealId, time.ms).status).toBe("acked");
    expect(core.ackFlushedDay(day, id, seal.sealId, time.ms).status).toBe("already_acked");
    expect(core.sealDay(day, id, "2026-03-20", time.ms).status).toBe("already_flushed");
  });
  test("reversed pruning and cold horizon never recreate expired days", () => {
    const { core, time, id, db } = setup();
    time.ms += 16 * 86400000;
    expect(core.sealDay(day, id, "2026-04-04", time.ms)).toMatchObject({
      reason: "pruned_expired",
    });
    expect(core.pruneExpiredDays("2026-04-04", "2026-04-18", time.ms).status).toBe("pruned");
    const n = db.changes();
    expect(core.pruneExpiredDays("2026-04-03", "2026-04-17", time.ms).status).toBe(
      "already_pruned",
    );
    expect(core.pruneExpiredDays("2026-04-04", "2026-04-18", time.ms).status).toBe(
      "already_pruned",
    );
    expect(db.changes()).toBe(n);
    expect(db.exec("SELECT * FROM day_meta")).toHaveLength(0);
  });
});

test("admission at exact total and secondary limits leaves room for headlines", async () => {
  const { db, core } = setup();
  const fold = (counters: Counter[]): ReturnType<Accumulator["fold"]> =>
    core.fold({ source: "browser", counters, rpcExpiresAtMs: first });
  await fold([headline, search]);
  db.exec("UPDATE day_meta SET daily_non_headline_writes=1499742,daily_row_writes=1499800");
  await fold([search]);
  expect(db.exec("SELECT * FROM day_meta")[0].daily_non_headline_writes).toBe(1499744);
  expect(await fold([search, headline])).toMatchObject({
    cappedClasses: ["non_headline_write_budget_exceeded"],
  });
  expect(db.exec("SELECT n FROM counters WHERE class='doco_headlines'")[0].n).toBe(2);
  db.exec("UPDATE day_meta SET daily_row_writes=2999742");
  await fold([headline]);
  expect(db.exec("SELECT * FROM day_meta")[0].daily_row_writes).toBe(2999744);
  expect(await fold([headline])).toMatchObject({
    cappedClasses: ["non_headline_write_budget_exceeded", "write_budget_exceeded"],
  });
  const changes = db.changes();
  await fold([headline]);
  expect(db.changes()).toBe(changes);
});

test("a cold fence or storage hold prevents the annual sweep and an expired call never creates a new key", async () => {
  for (const fence of ["B", undefined]) {
    const { db, core, time, id } = setup();
    const event = {
      source: "browser" as const,
      counters: [headline],
      views: [{ scope: "site" as const, subjectId: "" }],
      addressKey: "v4:192.0.2.1",
      rpcExpiresAtMs: first,
    };
    await core.fold(event);
    if (!fence) core.setRecoveryHold({ ...cold, expectedGenerationId: id });
    time.ms = Date.parse("2027-01-01T00:05:00Z");
    const changes = db.changes();
    const restart = new Accumulator(db, "pinned", fence, () => time.ms);
    expect(restart.getStatus().generationId).toBe(id);
    expect(restart.getRecoveryOp("B").saved).toBeNull();
    expect((await restart.fold({ ...event, rpcExpiresAtMs: time.ms })).status).toBe(
      "recovery_held",
    );
    expect(db.changes()).toBe(changes);
    expect(db.exec("SELECT year FROM epoch_keys")).toEqual([{ year: 2026 }]);
  }
  const { db, core, time } = setup();
  const event = {
    source: "browser" as const,
    counters: [headline],
    views: [{ scope: "site" as const, subjectId: "" }],
    addressKey: "v4:192.0.2.1",
    rpcExpiresAtMs: first,
  };
  await core.fold(event);
  const key = db.exec("SELECT key_id FROM epoch_keys")[0].key_id;
  time.ms = Date.parse("2027-01-01T00:04:59Z");
  await core.fold({ ...event, rpcExpiresAtMs: time.ms });
  expect(db.exec("SELECT year FROM epoch_keys")).toHaveLength(2);
  time.ms += 1000;
  const changes = db.changes();
  expect((await core.fold(event)).status).toBe("rpc_expired");
  expect(db.changes()).toBe(changes);
  await core.fold({ ...event, rpcExpiresAtMs: time.ms });
  const keys = db.exec("SELECT year,key_id FROM epoch_keys");
  expect(keys).toHaveLength(1);
  expect(keys[0].year).toBe(2027);
  expect(keys[0].key_id).not.toBe(key);
});

test("sealed counter and mixed sketch pages follow the primary key without sorting or omissions", () => {
  const { db, core, id, time } = setup();
  db.exec(
    "WITH RECURSIVE seq(n) AS (SELECT 2101 UNION ALL SELECT n-1 FROM seq WHERE n>1) INSERT INTO counters SELECT ?, 'doco_headlines','doco', printf('%04d',n),'reads','',1 FROM seq",
    day,
  );
  db.exec(
    "WITH RECURSIVE seq(n) AS (SELECT 2101 UNION ALL SELECT n-1 FROM seq WHERE n>1) INSERT INTO hll_sketches SELECT ?, 'doco',printf('%04d',n),'key',case when n>1800 then cast(x'02'||zeroblob(2048) as blob) else x'01000001' end FROM seq",
    day,
  );
  db.exec(
    "INSERT INTO counters SELECT '2026-04-03',class,subject_type,subject_id,metric,bucket,n FROM counters",
  );
  db.exec(
    "INSERT INTO hll_sketches SELECT '2026-04-03',scope,subject_id,key_id,sketch FROM hll_sketches",
  );
  time.ms += 86400000 + 300000;
  const sealed = core.sealDay(day, id, "2026-03-20", time.ms);
  if (sealed.status !== "sealed") throw Error(sealed.status);
  const exec = db.exec.bind(db);
  const plans: string[] = [];
  db.exec = (q, ...args) => {
    if (q.includes("LIMIT ?") && q.includes("ORDER BY"))
      plans.push(...exec("EXPLAIN QUERY PLAN " + q, ...args).map((r) => String(r.detail)));
    return exec(q, ...args);
  };
  for (const kind of ["counters", "hll"] as const) {
    let cursor: string | null = null;
    const keys: string[] = [];
    let pages = 0;
    do {
      const page = core.readPage(day, id, sealed.sealId, kind, cursor);
      if (page.status !== "page") throw Error(page.status);
      if (kind === "hll") {
        const size = page.rows.reduce((n, r) => n + (r.sketch as Uint8Array).byteLength, 0);
        expect(size).toBeLessThanOrEqual(256 * 1024);
      }
      keys.push(...page.rows.map((row) => String(row.subject_id)));
      cursor = page.cursor;
      pages++;
      if (pages > 30) throw Error("Cursor did not advance");
    } while (cursor !== null);
    console.info(kind, pages, plans.at(-1));
    expect(keys.length).toBe(2101);
    expect(new Set(keys).size).toBe(2101);
    expect(pages).toBeLessThanOrEqual(kind === "counters" ? 2 : 4);
    expect(keys[0]).toBe("0001");
  }
  expect(plans.length).toBeGreaterThan(2);
  for (const plan of plans) {
    expect(plan).toContain("INDEX sqlite_autoindex_");
    expect(plan).not.toContain("TEMP B-TREE");
  }
});

test("warn once when crossing either daily write budget or a class half-cap", async () => {
  const { db, core } = setup();
  const fold = (): ReturnType<Accumulator["fold"]> =>
    core.fold({ source: "browser", counters: [search], rpcExpiresAtMs: first });
  await fold();
  db.exec(
    "UPDATE day_meta SET daily_row_writes=1499871,daily_non_headline_writes=749871, search_keys=49999",
  );
  const warnings = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await core.fold({
      source: "browser",
      counters: [{ ...search, bucket: "b" }],
      rpcExpiresAtMs: first,
    });
    await fold();
    for (const name of ["daily_row_writes", "daily_non_headline_writes", "search_keys"])
      expect(warnings.mock.calls.flat()).toContain(name);
    expect(warnings.mock.calls).toHaveLength(3);
  } finally {
    warnings.mockRestore();
  }
});

test("sparse sketches fit the daily page budget", () => {
  const { db, core, id, time } = setup();
  db.exec(
    "WITH RECURSIVE seq(n) AS (SELECT 2001 UNION ALL SELECT n-1 FROM seq WHERE n>1) INSERT INTO hll_sketches SELECT ?, 'doco',printf('%04d',n),'key',x'01000001' FROM seq",
    day,
  );
  time.ms += 86400000 + 300000;
  const seal = core.sealDay(day, id, "2026-03-20", time.ms);
  if (seal.status !== "sealed") throw Error(seal.status);
  const page = core.readPage(day, id, seal.sealId, "hll", null);
  if (page.status !== "page") throw Error(page.status);
  expect(Math.ceil(300000 / page.rows.length) + 150).toBeLessThanOrEqual(96 * 20);
  expect(page.rows).toHaveLength(2000);
});

for (const requested of ["2026-06-03", "2026-06-05"]) {
  test(`recovery requested for ${requested} cannot collect before the original activation`, async () => {
    let now = Date.parse("2026-06-01");
    const db = new Local();
    const core = new Accumulator(db, "pinned", undefined, () => now);
    const generation = core.getStatus().generationId;
    if (!generation) throw Error("Missing generation");
    const activation = "2026-06-08";
    expect(core.activate(activation, generation, now).status).toBe("activated");
    now = Date.parse("2026-06-02");
    expect(core.setRecoveryHold({ ...cold, expectedGenerationId: generation }).status).toBe("held");
    const state = {
      enabled: null,
      start: null,
      analyticsStart: activation,
      generationStart: activation,
    };
    const plan = completionPlan(requested, state, false);
    if (plan.status !== "ready") throw Error("Invalid plan");
    const saved = core.completeRecovery("B", plan.minimumStartDay, now);
    now = Date.parse("2026-06-03");
    const fold = (): ReturnType<Accumulator["fold"]> =>
      core.fold({ source: "browser", counters: [headline], rpcExpiresAtMs: now });
    expect((await fold()).status).toBe("pre_activation");
    expect(db.exec("select day from day_meta")).toHaveLength(0);
    expect(saved).toMatchObject({ status: "completed", ingestStartDay: activation });
    expect(core.completeRecovery("B", plan.minimumStartDay, now)).toEqual(saved);
    now = Date.parse(activation);
    expect((await fold()).status).toBe("recorded");
    now += 86400000 + 300000;
    expect(
      core.sealDay(activation, String(core.getStatus().generationId), "2026-05-26", now),
    ).toMatchObject({ status: "sealed", expectedCounterRows: 1 });
  });
}
test("a saved recovery must still meet the activation floor at publication", () => {
  const state = { enabled: null, start: null, analyticsStart: "2026-06-08", generationStart: null };
  expect(completionPlan("2026-06-03", state, false, "2026-06-03").status).toBe("invalid_start_day");
  expect(completionPlan("2026-06-10", state, false)).toMatchObject({
    minimumStartDay: "2026-06-10",
  });
  expect(completionPlan("2026-06-03", { ...state, analyticsStart: null }, false)).toMatchObject({
    minimumStartDay: "2026-06-03",
  });
});

for (const request of ["2026-04-04", "2026-04-06"]) {
  test(`a second recovery requested for ${request} cannot reopen lost days`, async () => {
    const { core, id, time, db } = setup();
    const restart = "2026-04-10";
    expect(core.setRecoveryHold({ ...cold, opId: "A", expectedGenerationId: id }).status).toBe(
      "held",
    );
    const previous = core.completeRecovery("A", restart, time.ms);
    if (previous.status !== "completed") throw Error(previous.status);
    time.ms += 86400000;
    expect(
      core.setRecoveryHold({ ...cold, expectedGenerationId: previous.generationId }).status,
    ).toBe("held");
    const state = {
      enabled: null,
      start: null,
      analyticsStart: day,
      generationStart: previous.ingestStartDay,
    };
    const plan = completionPlan(request, state, false);
    if (plan.status !== "ready") throw Error(plan.status);
    const saved = core.completeRecovery("B", plan.minimumStartDay, time.ms);
    time.ms = Date.parse(request);
    const fold = (): ReturnType<Accumulator["fold"]> =>
      core.fold({ source: "browser", counters: [headline], rpcExpiresAtMs: time.ms });
    expect((await fold()).status).toBe("pre_activation");
    expect(db.exec("select day from day_meta")).toHaveLength(0);
    expect(saved).toMatchObject({ status: "completed", ingestStartDay: restart });
    expect(core.completeRecovery("B", plan.minimumStartDay, time.ms)).toEqual(saved);
    time.ms = Date.parse(restart);
    expect((await fold()).status).toBe("recorded");
    time.ms += 86400000 + 300000;
    expect(
      core.sealDay(restart, String(core.getStatus().generationId), "2026-03-28", time.ms),
    ).toMatchObject({ status: "sealed", expectedCounterRows: 1 });
  });
}

test("recovery validates and respects every configured start date", () => {
  const state = {
    enabled: "true",
    start: "2026-04-05",
    analyticsStart: day,
    generationStart: "2026-04-10",
  };
  expect(completionPlan(day, state, true)).toMatchObject({ minimumStartDay: "2026-04-10" });
  expect(completionPlan(day, { ...state, generationStart: day }, true)).toMatchObject({
    minimumStartDay: "2026-04-05",
  });
  expect(completionPlan("2026-04-12", state, true)).toMatchObject({
    minimumStartDay: "2026-04-12",
  });
  expect(completionPlan(day, { ...state, generationStart: "2026-04-31" }, true).status).toBe(
    "invalid_start_day",
  );
  expect(completionPlan(day, state, true, "2026-04-08").status).toBe("invalid_start_day");
});
import { browserBatch } from "../events";
import { signAnalyticsToken, signSearchToken } from "../../analytics-token";
test("breakdown admission is all-or-none across scopes and sealed pages never mix classes", async () => {
  const { db, core, time, id } = setup();
  const keys = { ANALYTICS_TOKEN_SECRET: "offline" };
  const doco = crypto.randomUUID(),
    project = crypto.randomUUID();
  const token = signAnalyticsToken(doco, crypto.randomUUID(), project, keys);
  const batch = browserBatch(
    [
      { type: "view", token, referrer: "direct" },
      { type: "leave", token, scroll: "75-100", time: "1-3m" },
    ],
    keys,
    "v4:192.0.2.1",
  );
  if (!batch) throw Error("expected valid input");
  db.exec("update do_meta set doco_breakdowns_cap=5,search_cap=2");
  await core.fold({ ...batch, rpcExpiresAtMs: first });
  const click = browserBatch(
    [{ type: "search_click", token: signSearchToken(doco, project, keys), rank: "1" }],
    keys,
    "v4:192.0.2.1",
  );
  if (!click) throw Error("expected valid input");
  await core.fold({ ...click, rpcExpiresAtMs: first });
  time.ms += 86400000 + 300000;
  const seal = core.sealDay(day, id, "2026-03-20", time.ms);
  if (seal.status !== "sealed") throw Error("missing seal");
  expect(seal).toMatchObject({
    expectedCounterRows: 4,
    expectedBreakdownRows: 3,
    expectedHllRows: 6,
    cappedClasses: ["doco_breakdowns", "search"],
  });
  for (const kind of ["breakdowns", "counters"] as const) {
    const page = core.readPage(day, id, seal.sealId, kind, null);
    if (page.status !== "page") throw Error("missing page");
    expect(page.rows).toHaveLength(kind === "breakdowns" ? 3 : 4);
    expect(
      page.rows.every(
        (row) => row.metric === (kind === "breakdowns" ? "referrer_category" : "page_views"),
      ),
    ).toBe(true);
  }
});

test("exhausted breakdown capacity preserves search totals but admits no partial ranks or cohorts", async () => {
  const { db, core, time, id } = setup();
  db.exec("update do_meta set search_breakdowns_cap=1");
  const batch = browserBatch(
    [
      { type: "search_run", zero: true, kind: "other", surface: "hero" },
      {
        type: "search_click",
        token: signSearchToken(crypto.randomUUID(), crypto.randomUUID(), {
          ANALYTICS_TOKEN_SECRET: "test",
        }),
        rank: "3",
      },
    ],
    { ANALYTICS_TOKEN_SECRET: "test" },
    "v4:192.0.2.1",
  );
  if (!batch) throw Error("invalid search");
  await core.fold({ ...batch, rpcExpiresAtMs: first });
  time.ms += 86400000 + 300000;
  expect(core.sealDay(day, id, "2026-03-20", time.ms)).toMatchObject({
    expectedCounterRows: 5,
    expectedBreakdownRows: 0,
    expectedHllRows: 0,
    cappedClasses: ["search_breakdowns"],
  });
});

test("contributor capacity follows the catalogue with independent limits", () => {
  const { core, db } = setup();
  for (const [docs, projects, expected] of [
    [100000, 1, 200000],
    [30000, 5000, 150020],
    [10, 1, 100000],
  ]) {
    core.updateCapacityCaps(docs, projects, 0, first);
    expect(db.exec("select cohort_hll_subjects_cap from do_meta")[0].cohort_hll_subjects_cap).toBe(
      expected,
    );
  }
});

test("catalogue pressure cannot crowd out site contributors", async () => {
  const { db, core } = setup();
  db.exec("update do_meta set cohort_hll_subjects_cap=8");
  const keys = { ANALYTICS_TOKEN_SECRET: "test" },
    address = "v4:192.0.2.1";
  const token = signAnalyticsToken(
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    keys,
  );
  const batch = browserBatch(
    [
      { type: "view", token, referrer: "direct" },
      { type: "search_run", surface: "hero", kind: "other", zero: true },
    ],
    keys,
    address,
  );
  if (!batch) throw Error("invalid batch");
  await core.fold({ ...batch, rpcExpiresAtMs: first });
  expect(
    db
      .exec("select scope from hll_sketches where scope like '%\\_%' escape '\\' order by scope")
      .map((row) => row.scope),
  ).toEqual(["project_ref", "site_ref", "site_search", "site_search_zero"]);
});
