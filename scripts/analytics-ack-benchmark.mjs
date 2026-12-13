// Run with node from the project root. Only the local Miniflare namespace is seeded.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const entry = `
import { AnalyticsAccumulator } from "./workers/cron/index.ts"
export class AckBench extends AnalyticsAccumulator {
  seed(day, dense) {
    const sql = this.ctx.storage.sql
    // Backdate a fresh fixture so we can use real seal and ack RPCs today.
    sql.exec("UPDATE do_meta SET initialized_at=?, ingest_start_day=? WHERE id=1", day, day)
    const subjects = "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<99999), subjects AS (SELECT i, printf('%08x-0000-4000-8000-000000000000', (i*2654435761)%4294967296) AS id FROM n) "
    for (const [cls, type, metric] of [
      ["doco_headlines", "doco", "reads"],
      ["doco_headlines", "doco", "views"],
      ["doco_versions", "doco_version", "reads"],
    ]) {
      sql.exec(subjects + "INSERT INTO counters SELECT ?,?,?,id,?,'',1 FROM subjects", day, cls, type, metric)
    }
    sql.exec(subjects + "INSERT INTO hll_sketches SELECT ?,CASE WHEN i=0 THEN 'site' ELSE 'doco' END,CASE WHEN i=0 THEN '' ELSE id END,?,? FROM subjects",
      day, crypto.randomUUID(), dense ? new Uint8Array(2049).fill(2) : new Uint8Array([1,0,1,1]))
    return this.getStatus().generationId
  }
  inspect(day) {
    return this.ctx.storage.sql.exec("SELECT flushed, (SELECT count(*) FROM counters) AS counters, (SELECT count(*) FROM hll_sketches) AS sketches FROM day_meta WHERE day=?", day).one()
  }
}
export default {
  async fetch(request, env) {
    const {name, day, action, generationId, sealId} = await request.json()
    const ns = env.ACK_BENCH
    const stub = ns.get(ns.idFromName(name))
    if (action === "seed") {
      const generation = await stub.seed(day, name.startsWith("dense"))
      return Response.json(await stub.sealDay(day, generation, day, Date.now()+15000))
    }
    if (action === "inspect") return Response.json(await stub.inspect(day))
    return Response.json(await stub.ackFlushedDay(day, generationId, sealId, Date.now()+15000))
  }
}
`;
const output = await build({
  stdin: { contents: entry, resolveDir: process.cwd(), loader: "ts" },
  bundle: true,
  external: ["cloudflare:workers"],
  format: "esm",
  write: false,
});
const mf = new Miniflare({
  modules: true,
  script: output.outputFiles[0].text,
  compatibilityDate: "2026-05-17",
  durableObjectsPersist: false,
  durableObjects: { ACK_BENCH: { className: "AckBench", useSQLite: true } },
  outboundService: () => {
    throw Error("Offline only");
  },
});
try {
  const day = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  for (let i = 1; i <= 3; i++) {
    for (const name of ["sparse-" + i, "dense-" + i]) {
      const call = async (action, tuple = {}) => {
        const response = await mf.dispatchFetch("https://ack-bench.invalid/", {
          method: "POST",
          body: JSON.stringify({ name, day, action, ...tuple }),
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      const seal = await call("seed");
      assert.equal(seal.status, "sealed");
      assert.equal(seal.expectedCounterRows, 300000);
      assert.equal(seal.expectedHllRows, 100000);
      const tuple = { generationId: seal.generationId, sealId: seal.sealId };
      const start = performance.now();
      const ack = await call("ack", tuple);
      const elapsed = performance.now() - start;
      assert.equal(ack.status, "acked");
      assert.deepEqual(await call("inspect"), { flushed: 1, counters: 0, sketches: 0 });
      const replayStart = performance.now();
      const replay = await call("ack", tuple);
      const replayMs = performance.now() - replayStart;
      assert.equal(replay.status, "already_acked");
      console.log(
        name,
        ack.status,
        elapsed.toFixed(1),
        "ms",
        replay.status,
        replayMs.toFixed(1),
        "ms",
      );
    }
  }
} finally {
  await mf.dispose();
}
