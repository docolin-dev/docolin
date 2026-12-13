// Local-only workerd smoke test. Both namespaces use disposable storage.
import { Miniflare } from "miniflare";
import { build } from "esbuild";
import assert from "node:assert/strict";

const entry = `
import { DurableObject } from "cloudflare:workers"
import cron, { AnalyticsAccumulator } from "./workers/cron/index.ts"
import { Accumulator } from "./src/lib/server/analytics/accumulator/core.ts"
import { health } from "./src/lib/server/analytics/context.ts"
import { purgeCacheUrls } from "./src/lib/sync/cache-purge.ts"
export {AnalyticsAccumulator}
export class Smoke extends DurableObject {
 async exercise(){
  const store=this.ctx.storage
  let now=Date.parse("2026-04-01")
  const core=new Accumulator({
    exec:(query,...params)=>store.sql.exec(query,...params).toArray(),
    transactionSync:(fn)=>store.transactionSync(fn),
    getDatabaseSizeBytes:()=>store.sql.databaseSize
  },this.ctx.id.toString(),undefined,()=>now,1024*1024)
  const id=core.getStatus().generationId
  const day="2026-04-02"
  core.activate(day,id,now)
  now+=86400000
  const event={source:"browser",counters:[{class:"doco_headlines",subjectType:"site",subjectId:"",metric:"reads",bucket:"",n:1}],views:[{scope:"site",subjectId:""}],addressKey:"v4:192.0.2.1"}
  const recorded=await core.fold({...event,rpcExpiresAtMs:now})
  now+=86400000+300000
  const seal=core.sealDay(day,id,"2026-03-20",now)
  const counter=core.readPage(day,id,seal.sealId,"counters",null)
  const sketch=core.readPage(day,id,seal.sealId,"hll",null)
  const ack=core.ackFlushedDay(day,id,seal.sealId,now)
  await core.fold({...event,rpcExpiresAtMs:now})
  // A live day must survive when releasing the previous day alone is enough.
  store.sql.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1100) INSERT INTO hll_sketches SELECT '2026-04-03','doco',cast(i AS text),'k',cast(x'02'||zeroblob(2048) AS blob) FROM n")
  now+=86400000
  await core.fold({...event,rpcExpiresAtMs:now})
  const prune=core.pruneExpiredDays("2026-03-21","2026-04-04",now)
  prune.after=store.sql.databaseSize
  prune.retained=store.sql.exec("SELECT count(*) AS n FROM counters WHERE day='2026-04-04'").one().n
  return {recorded:recorded.status,seal:seal.status,n:counter.rows[0].n,tag:sketch.rows[0].sketch[0],ack:ack.status,prune}
 }
}
export default {scheduled:cron.scheduled,async fetch(req,env){
 if(new URL(req.url).pathname==="/api/cron/analytics-health"){
  return health({request:req,platform:{env}})
 }
 if(new URL(req.url).pathname==="/purge"){
  return Response.json(await purgeCacheUrls(["https://local.invalid/stats"]))
 }
 if(new URL(req.url).pathname==="/exercise"){
 const ns=env.SMOKE
 return Response.json(await ns.get(ns.idFromName("local")).exercise())
 }
 return cron.fetch(req,env)
}}
`;
const output = await build({
  stdin: { contents: entry, resolveDir: process.cwd(), loader: "ts" },
  bundle: true,
  alias: { "$env/dynamic/private": "cloudflare:workers" },
  external: ["cloudflare:workers", "node:*"],
  format: "esm",
  write: false,
});
const scheduledCalls = [];
const target = "local/br-test/db/ep-test.invalid";
const requests = [];
let redirect = false;
const options = {
  outboundService: async (req) => {
    const path = new URL(req.url).pathname;
    requests.push(path);
    if (redirect)
      return new Response("Simulated redirect", {
        status: 307,
        headers: { Location: "https://other.invalid/redirected" },
      });
    if (path === "/sql") {
      // Neon HTTP returns array rows with a separate field description.
      return Response.json({
        fields: ["db", "marker", "pin", "generation", "start_day"].map((name) => ({
          name,
          dataTypeID: 25,
        })),
        rows: [["db", target, null, null, null]],
      });
    }
    if (path === "/client/v4/zones/local/purge_cache") return Response.json({ success: true });
    if (path === "/api/e") {
      assert.equal(req.headers.get("Authorization"), "Bearer probe-only");
      const { canary, slotIndex, probePayload } = await req.json();
      assert(canary && Number.isInteger(slotIndex) && probePayload.type === "view");
      return Response.json(
        { ok: true, status: "recovery_held", generationId: null },
        { headers: { "X-Docolin-Canary": "1" } },
      );
    }
    if (path === "/api/cron/rollup-stats")
      scheduledCalls.push({
        method: req.method,
        auth: req.headers.get("Authorization"),
        body: await req.json(),
      });
    return new Response("ok");
  },
  modules: true,
  script: output.outputFiles[0].text,
  compatibilityDate: "2026-05-17",
  compatibilityFlags: ["nodejs_compat"],
  durableObjects: {
    ANALYTICS_ACCUMULATOR: { className: "AnalyticsAccumulator", useSQLite: true },
    SMOKE: { className: "Smoke", useSQLite: true },
  },
  bindings: {
    CANONICAL_ANALYTICS_ORIGIN: "https://local.invalid",
    ANALYTICS_DB_TARGET_ID: target,
    DATABASE_URL: "postgresql://local:fixture@ep-test.invalid/db",
    CLOUDFLARE_ZONE_ID: "local",
    CLOUDFLARE_CACHE_PURGE_TOKEN: "local-only",
    DOCOLIN_BASE_URL: "http://localhost:8787",
    ANALYTICS_CANARY_SECRET: "probe-only",
    CRON_SECRET: "local-only",
    ANALYTICS_DO_INSTANCE: "test",
    CF_VERSION_METADATA: { id: "local" },
  },
};
const mf = new Miniflare(options);
try {
  const health = "https://local.invalid/health/analytics-do";
  assert.equal((await mf.dispatchFetch(health)).status, 401);
  const res = await mf.dispatchFetch(health, { headers: { Authorization: "Bearer local-only" } });
  assert.equal(res.status, 200);
  const live = await res.json();
  assert.equal(live.doObjectIdHex.length, 64);
  assert.equal(live.cronEnabled, false);
  const appHealth = () =>
    mf.dispatchFetch("https://local.invalid/api/cron/analytics-health", {
      headers: { Authorization: "Bearer local-only", "X-Expected-Db-Target-Id": target },
    });
  const purge = async () => (await mf.dispatchFetch("https://local.invalid/purge")).json();
  const app = await appHealth();
  const purged = await purge();
  assert.deepEqual([app.status, purged], [200, true]);
  const status = await app.json();
  assert.equal(status.dbTargetOk, true);
  assert.equal(status.doObjectIdHex, live.doObjectIdHex);
  assert.equal(status.versionId, "local");
  assert.equal(status.ingestEnabled, false);
  redirect = true;
  assert.equal((await appHealth()).status, 503);
  assert.equal(await purge(), false);
  redirect = false;
  const pair = ["/sql", "/client/v4/zones/local/purge_cache"];
  assert.deepEqual(requests, [...pair, ...pair]);
  const exercise = await mf.dispatchFetch("https://local.invalid/exercise");
  assert.equal(exercise.status, 200);
  const { prune, ...result } = await exercise.json();
  assert.deepEqual(result, { recorded: "recorded", seal: "sealed", n: 1, tag: 1, ack: "acked" });
  console.log("Local SQLite size probe", prune);
  assert(prune.databaseSizeBytes > 1024 * 1024);
  assert(prune.after < 1024 * 1024);
  assert.equal(prune.retained, 1);
  const trigger = async () => {
    const worker = await mf.getWorker();
    await worker.scheduled({ cron: "*/15 * * * *" });
  };
  await trigger();
  assert.equal(scheduledCalls.length, 0);
  await mf.setOptions({
    ...options,
    bindings: { ...options.bindings, ANALYTICS_CRON_ENABLED: "true" },
  });
  await trigger();
  assert.equal(scheduledCalls.length, 1);
  assert.equal(scheduledCalls[0].auth, "Bearer local-only");
  assert.equal(scheduledCalls[0].method, "POST");
  assert.deepEqual(scheduledCalls[0].body.canaryProbeStatus, {
    status: "recovery_held",
    generationId: null,
  });
  assert(Number.isSafeInteger(scheduledCalls[0].body.scheduledStartedAtMs));
  assert.equal(prune.prunedThroughDay, "2026-04-03");
  console.log("Local workerd checks passed", prune);
} finally {
  await mf.dispose();
}
