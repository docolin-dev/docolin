// Run only against a verified direct development endpoint. All fixture and
// result tables are logged and isolated in a fresh disposable schema.
import { Client, neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import { rollupUpdateTables, verifyFoundation, verifyTarget } from "./verify-analytics-target";
import { targetFor } from "../src/lib/server/analytics/db-target";
import { plusDays } from "../src/lib/server/analytics/accumulator/storage";
import { prepareSettlement } from "../src/lib/server/analytics/settle";
import * as schema from "../src/lib/server/db/schema";

// Keep the first three SQL words for the timing log, even for multiline queries.
function queryLabel(query: string): string {
  const words: string[] = [];
  let word = "";
  for (const char of query) {
    if (char.trim()) {
      word += char;
    } else if (word) {
      words.push(word);
      word = "";
      if (words.length === 3) break;
    }
  }
  if (word) words.push(word);
  return words.join(" ");
}

let phase = "verification";
async function benchmark(): Promise<void> {
  const args = process.argv.slice(2);
  const atCaps = args.length === 1 && args[0] === "--pr1-caps";
  const withHistory = args.length === 1 && args[0] === "--history";
  const full = withHistory || (args.length === 1 && args[0] === "--full");
  const integrated = full || (args.length === 1 && args[0] === "--integrated");
  const versionReads = full ? 25 : 1;
  const history = withHistory ? 2_000_000 : 0;
  const qualifying = full ? 1000 : 0;
  const breakdownCount = full ? 50000 : integrated ? 40000 : 0;
  let timedOut = false;
  if (args.length && !atCaps && !integrated)
    throw Error("Expected --history, --full, --integrated, --pr1-caps or no arguments");
  const sketchCount = integrated || atCaps ? 100000 : 300000;
  const headlineCount = integrated || atCaps ? 200000 : 270000;
  const days = integrated || atCaps ? 3 : 2;
  console.info({
    sketchCount,
    headlineCount,
    versionCount: 300000 - headlineCount,
    days,
    history,
    qualifying,
    breakdownCount,
  });
  const url = await verifyTarget("dev", "check");
  await verifyFoundation(url);
  const id = String(process.env.ANALYTICS_DB_TARGET_ID);
  const target = targetFor(url, id);
  if (new URL(url).hostname !== target.canonicalEndpointHost)
    throw Error("Direct endpoint required");
  let client = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  client.on("error", () => console.error("Benchmark connection closed"));
  await client.connect();
  let ended = false;
  try {
    const check = async (): Promise<void> => {
      const result = await client.query(
        "select current_database() as db,(select value from public.meta where key='db_target_id') as marker",
      );
      if (result.rows[0].db !== target.databaseName || result.rows[0].marker !== id)
        throw Error("Wrong target");
    };
    await check();
    const names = [
      "analytics_breakdown_snapshots",
      "analytics_dominance_bounds",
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
    ];
    const fixture = "analytics_bench_" + crypto.randomUUID().replaceAll("-", "");
    await client.query("CREATE SCHEMA " + fixture);
    console.info("Isolated benchmark schema", fixture);
    try {
      await client.query(
        "SET statement_timeout='60s'; SET search_path TO " +
          fixture +
          ", public;" +
          names
            // LIKE INCLUDING ALL omits table storage options.
            .map((name) => {
              const storage = rollupUpdateTables.includes(name) ? " WITH (fillfactor=50)" : "";
              return `CREATE TABLE ${name} (LIKE public.${name} INCLUDING ALL)${storage};`;
            })
            .join(""),
      );
      await client.query(`
    CREATE TABLE meta(key text PRIMARY KEY, value text);
    INSERT INTO meta VALUES ('analytics_epoch','1'),('analytics_do_generation_id','g'),('analytics_do_object_id_hex','pin');
    CREATE TABLE projects AS SELECT gen_random_uuid() AS id;
    CREATE TABLE git_sources AS SELECT gen_random_uuid() AS id,id AS project_id FROM projects;
    CREATE TABLE docos AS SELECT i,gen_random_uuid() AS id,project_id,id AS git_source_id,
      'doc' AS path_in_source,gen_random_uuid() AS latest_published_version_id FROM git_sources,generate_series(1,300000) i;
    CREATE TABLE versions AS SELECT latest_published_version_id AS id,id AS doco_id FROM docos;
    CREATE UNIQUE INDEX ON projects(id);
    CREATE UNIQUE INDEX ON docos(id);
    CREATE UNIQUE INDEX ON versions(id);
    CREATE INDEX ON versions(doco_id);
    ALTER TABLE ${fixture}.analytics_dominance_bounds
      ADD FOREIGN KEY(project_id) REFERENCES ${fixture}.projects(id) ON DELETE CASCADE,
      ADD FOREIGN KEY(doco_id) REFERENCES ${fixture}.docos(id) ON DELETE CASCADE;`);
      // LIKE omits foreign keys. Check the fixture owns both referenced tables.
      const keys =
        await client.query(`select count(distinct confrelid)::int as parents from pg_constraint
        where conrelid='${fixture}.analytics_dominance_bounds'::regclass and contype='f' and convalidated
        and confrelid in ('${fixture}.projects'::regclass,'${fixture}.docos'::regclass)`);
      if (keys.rows[0].parents !== 2) throw Error("Missing fixture foreign keys");
      if (full) {
        phase = "seed historical versions";
        await client.query(`
          insert into versions select gen_random_uuid(),id from docos cross join generate_series(1,2);
          ALTER TABLE analytics_flush_counters_stage SET (autovacuum_enabled=false);
          ALTER TABLE analytics_flush_hll_stage SET (autovacuum_enabled=false);`);
      }
      if (withHistory) {
        phase = "seed inactive totals";
        for (let start = 0; start < history; start += 250000)
          await client.query(
            `insert into analytics_totals(subject_type,subject_id,metric,bucket,n)
            select 'doco_version',md5(i::text)::uuid::text,'page_views','',99
            from generate_series($1::int+1,$1::int+250000) i`,
            [start],
          );
      }
      await client.query(
        "ANALYZE docos; ANALYZE versions; ANALYZE projects; ANALYZE git_sources; ANALYZE analytics_totals",
      );
      // Use recent days within one calendar year so both exercise
      // the ordinary retention path even around New Year.
      const {
        rows: [clock],
      } = await client.query<{ yesterday: string }>(
        "select ((clock_timestamp() at time zone 'UTC')::date-1)::text as yesterday",
      );
      let last = clock.yesterday;
      while (plusDays(last, 1 - days).slice(0, 4) !== last.slice(0, 4)) last = plusDays(last, -1);
      const first = plusDays(last, 1 - days);
      await client.query(
        "insert into meta values ('analytics_start_day',$1),('breakdowns_start_day',$1),('breakdowns_publish_enabled','true')",
        [first],
      );
      // Keep the original stress mix. At PR 1 caps, one third of the
      // counters are version-only and sketches cover half the headlines.
      for (let number = 1; number <= days; number++) {
        const day = plusDays(first, number - 1);
        phase = "seed day " + String(number);
        await client.query(
          `INSERT INTO analytics_flush_counters_stage
        SELECT $1,'seal',case when is_version then 'doco_versions' else 'doco_headlines' end,
          case when is_version then 'doco_version' else 'doco' end,
          case when is_version then latest_published_version_id else id end::text,'reads','',case when is_version then $3::int when i<=$4::int then 75 else 1 end
          FROM (SELECT *,case when $2::boolean then i>200000 else i%10=0 end is_version FROM docos) d`,
          [day, atCaps || integrated, versionReads, qualifying],
        );
        await client.query(
          `WITH sketches AS MATERIALIZED (
        SELECT hll_add_agg((2048+i+$2::int)::bigint::hll_hashval,11,5,0,1) AS dense,
        hll_add_agg((2048+i+$2::int)::bigint::hll_hashval,11,5,0,1) FILTER (WHERE i<=$4::int) AS sparse
        FROM generate_series(1,1024) i)
        INSERT INTO analytics_flush_hll_stage
        SELECT $1,'seal','doco',id::text,'key',case when i%100=1 then dense else sparse end FROM docos,sketches WHERE i<=$3::int`,
          [day, number, sketchCount, full ? 32 : 8],
        );
        // Exercise the combined fold limit with synthetic scroll buckets. The
        // first 1,000 subjects qualify for a new public snapshot on each full day.
        const breakdowns = integrated
          ? (
              await client.query(
                `select 'doco_breakdowns' as class,'doco' as subject_type,id::text as subject_id,
                'scroll_depth' as metric,case when second then '25-50' else '0-25' end as bucket,
                case when second then 25 when i<=$2::int then 50 else 1 end as n
                from docos cross join (values(false),(true)) as buckets(second)
                where i<=case when second then $2::int else $1::int-$2::int end`,
                [breakdownCount, qualifying],
              )
            ).rows
          : [];
        if (breakdowns.length !== breakdownCount) throw Error("Missing breakdown input");
        if (integrated)
          await client.query(
            "insert into analytics_flush_hll_stage select day,seal_id,'doco_leave',subject_id,key_id,sketch from analytics_flush_hll_stage where day=$1 and scope='doco'",
            [day],
          );
        if (full)
          await client.query(
            "insert into analytics_flush_hll_stage select day,seal_id,'doco_ref',subject_id,key_id,sketch from analytics_flush_hll_stage where day=$1 and scope='doco'",
            [day],
          );
        // Full runs deliberately use no stage statistics, then current statistics,
        // then the previous day's statistics. Only fixture autovacuum is disabled.
        if (!full || number === 2)
          await client.query(
            "ANALYZE analytics_flush_counters_stage; ANALYZE analytics_flush_hll_stage",
          );
        if (full) console.info("Stage statistics", ["none", "current", "previous day"][number - 1]);
        const times: number[] = [];
        let previous = 0;
        function endStep(): void {
          if (previous) times.push(Math.round(performance.now() - previous));
          previous = 0;
        }
        const transaction = () =>
          drizzle(client, {
            schema,
            logger: {
              logQuery(query) {
                phase = "day " + String(number) + " " + queryLabel(query);
                endStep();
                previous = performance.now();
              },
            },
          });
        const [stage] = await transaction()
          .insert(schema.analyticsFlushProgress)
          .values({
            day,
            generationId: "g",
            sealId: "seal",
            expectedCounterRows: 300000,
            expectedHllRows: full ? 3 * sketchCount : integrated ? 2 * sketchCount : sketchCount,
            expectedBreakdownRows: breakdowns.length,
            canarySlotsLo: (1n << 48n) - 1n,
            canarySlotsHi: (1n << 48n) - 1n,
            countersDone: true,
            hllDone: true,
          })
          .returning();
        for (let attempt = 0; attempt < 3; attempt++) {
          const tx = transaction();
          times.length = 0;
          try {
            await client.query(
              "BEGIN ISOLATION LEVEL READ COMMITTED; SET LOCAL work_mem='32MB'; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='10s'; SET LOCAL transaction_timeout='20s'",
            );
            previous = 0;
            const begin = performance.now();
            await check();
            const lock = await client.query(
              "SELECT pg_try_advisory_xact_lock(hashtext('analytics_promote')) AS acquired",
            );
            if (!lock.rows[0].acquired) throw Error("Concurrent promotion");
            const finalize = await prepareSettlement(
              tx,
              {
                day: stage.day,
                first,
                epoch: "1",
                generation: "g",
                pin: "pin",
              },
              { seal: "seal", rows: breakdowns },
            );
            endStep();
            const start = performance.now();
            await client.query("SELECT pg_advisory_xact_lock(hashtext('analytics_frontier'))");

            await check();
            if (!(await finalize())) throw Error("Settlement failed");
            endStep();
            if (number === 2 && attempt === 0) {
              const beforeRollback = performance.now();
              console.info("before forced rollback", times);
              if (
                beforeRollback - start > 5000 ||
                beforeRollback - begin > 20000 ||
                Math.max(...times) > 10000
              )
                throw Error("Budget exceeded before forced rollback");
              phase = "deliberate rollback after terminal write";
              await client.query("ROLLBACK");
              console.info("Testing retry after rollback", day);
              continue;
            }
            phase = "commit day " + String(number);
            await client.query("COMMIT");
            const elapsed = Math.round(performance.now() - start);
            const total = Math.round(performance.now() - begin);
            console.info({
              day,
              lockThroughCommitMs: elapsed,
              transactionMs: total,
              drizzleStepMs: times,
            });
            phase = "check day " + String(number);
            const result = await client.query(
              `with chart as (
                select subject_id,metric,bucket,n from analytics_counters_daily where day=$2 and subject_type='doco_version'
              ), totals as (
                select count(*)::int as total_rows,
                  count(*) filter(where metric='page_views' and n=99)::int as inactive,
                  count(*) filter(where metric='reads' and subject_type='doco_version' and n=$3::int*$1::int)::int as versions,
                  count(*) filter(where metric='reads' and subject_type='doco' and n=$1::int)::int as headlines,
                  count(*) filter(where metric='reads' and subject_type='doco' and n=75*$1::int)::int as busy,
                  count(*) filter(where metric='scroll_depth' and bucket='0-25' and n=$1::int)::int as small,
                  count(*) filter(where metric='scroll_depth' and bucket='0-25' and n=50*$1::int)::int as large,
                  count(*) filter(where metric='scroll_depth' and bucket='25-50' and n=25*$1::int)::int as second
                from analytics_totals
              ), annual as (
                select count(*)::int as n, count(*) filter(where hll_type(sketch)=4)::int as dense,
                  count(*) filter(where reads=$1)::int as readers,
                  count(*) filter(where reads=75*$1)::int as busy_readers,
                  count(*) filter(where round(hll_cardinality(sketch))=$4::int+$1)::int as sparse
                from analytics_uniques_yearly
              )
              select totals.*,annual.*,
                (select count(*)::int from chart) as chart_rows,
                (select count(*)::int from chart join docos on latest_published_version_id=subject_id::uuid
                  where i>200000 and metric='reads' and bucket='' and n=25) as chart_reads
              from totals,annual`,
              [number, day, versionReads, full ? 31 : 7],
            );
            const row = result.rows[0];
            console.info(row);
            if (
              row.n !== Math.max(headlineCount, sketchCount) ||
              row.total_rows !== history + 300000 + breakdownCount ||
              row.inactive !== history ||
              row.versions !== 300000 - headlineCount ||
              row.headlines !== headlineCount - qualifying ||
              row.busy !== qualifying ||
              row.small !== breakdownCount - 2 * qualifying ||
              row.large !== qualifying ||
              row.second !== qualifying ||
              row.chart_rows !== (full ? 100000 : 0) ||
              row.chart_reads !== row.chart_rows ||
              row.dense !== sketchCount / 100 ||
              row.readers !== headlineCount - qualifying ||
              row.busy_readers !== qualifying ||
              row.sparse !== sketchCount - sketchCount / 100
            )
              throw Error("Missing promotions");
            if (integrated) {
              const { rows } = await client.query(
                `select count(*)::int as snapshots,
                 count(*) filter(where cohort_events=$1::int and published_json is null)::int as pending,
                 count(*) filter(where cohort_events=0 and published_json is not null and published_as_of_day=$2::date
                    and raw_total_at_publish=75*$1::int)::int as published from analytics_breakdown_snapshots`,
                [number, day],
              );
              console.info(rows[0]);
              if (
                rows[0].snapshots !== breakdownCount - qualifying ||
                rows[0].pending !== breakdownCount - 2 * qualifying ||
                rows[0].published !== qualifying
              )
                throw Error("Missing cohorts");
            }
            if (elapsed > 5000 || total > 20000 || Math.max(...times) > 10000)
              throw Error("Budget exceeded");
            break;
          } catch (error) {
            const cause = error instanceof Error ? (error.cause ?? error) : error;
            if (
              attempt === 2 ||
              !cause ||
              typeof cause !== "object" ||
              !("code" in cause) ||
              (cause.code !== "57014" && cause.code !== "25P04") ||
              phase.startsWith("commit") ||
              phase.startsWith("check")
            )
              throw error;
            timedOut = true;
            console.warn("Timed out before COMMIT, retrying same stage", phase, cause.code, times);
            if (cause.code === "57014") {
              await client.query("ROLLBACK");
              continue;
            }
            await client.end().catch(() => undefined);
            const verified = await verifyTarget("dev", "check");
            if (targetFor(verified, id).canonicalEndpointHost !== new URL(verified).hostname)
              throw Error("Direct endpoint required");
            client = new Client({ connectionString: verified, connectionTimeoutMillis: 5000 });
            client.on("error", () => console.error("Benchmark reconnect closed"));
            await client.connect();
            await check();
            await client.query(
              "SET statement_timeout='60s'; SET search_path TO " + fixture + ", public",
            );
            const kept = await client.query(
              "select seal_id from analytics_flush_progress where day=$1",
              [day],
            );
            if (kept.rows[0]?.seal_id !== stage.sealId) throw Error("Stage was not preserved");
          }
        }
      }
      if (timedOut) {
        phase = "recovered after timeout, repeat the benchmark";
        throw Error("Budget exceeded");
      }
    } finally {
      // A server transaction timeout closes the WebSocket. Clean up via
      // an independent verified connection even in that case.
      ended = true;
      await client.end().catch(() => undefined);
      const cleanup = neon(await verifyTarget("dev", "check"), {
        fetchOptions: { redirect: "error", signal: AbortSignal.timeout(15000) },
      });
      const ownTables = [...names, "meta", "projects", "git_sources", "docos", "versions"];
      await cleanup.transaction([
        cleanup.query(
          "DROP TABLE IF EXISTS " + ownTables.map((name) => fixture + "." + name).join(","),
        ),
        cleanup.query("DROP SCHEMA " + fixture + " RESTRICT"),
      ]);
      console.info("Benchmark schema removed");
    }
  } finally {
    if (!ended) await client.end().catch(() => undefined);
  }
}
await benchmark().catch((error: unknown) => {
  const cause = error instanceof Error ? (error.cause ?? error) : error;
  console.error(
    "Analytics benchmark failed",
    phase,
    typeof cause === "object" && cause && "code" in cause ? cause.code : "check fixture or budget",
  );
  process.exitCode = 1;
});
