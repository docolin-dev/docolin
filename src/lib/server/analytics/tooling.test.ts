import { test, expect } from "bun:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseOperation,
  runKit,
  requireFoundation,
} from "../../../../scripts/verify-analytics-target";

test("human operator syntax is documented, explicit and target-bound", () => {
  const guide = readFileSync("scripts/analytics-checks.md", "utf8");
  expect(guide).toContain("bun scripts/verify-analytics-target.ts --phase=preflight");
  expect(guide).toContain("bun scripts/verify-analytics-target.ts --phase=post-deploy");
  for (const action of ["migrate", "bootstrap-production-target"]) {
    const args = [
      "--mode=production",
      "--expect-target=<id>",
      "--action=" + action,
      "--confirm-production=<id>",
    ];
    expect(guide).toContain(args.join(" "));
    expect(parseOperation(args, "<id>")).toEqual({ mode: "production", action });
    for (const altered of [
      args.slice(0, -1),
      args.concat("--url=other"),
      [...args.slice(0, -1), "--confirm-production=x"],
    ])
      expect(() => parseOperation(altered, "<id>")).toThrow();
  }
  expect(() => parseOperation(["--mode=dev", "--action=push", "--config=other"], "test")).toThrow();
});
test("post-migration checks reject an incomplete or mistyped analytics foundation", () => {
  for (const row of [
    { tables: 0, sketches: 0, coverage: 0 },
    { tables: 15, sketches: 4, coverage: 0 },
    { tables: 15, sketches: 3, coverage: 1 },
    { tables: 14, sketches: 4, coverage: 1 },
  ]) {
    expect(() => {
      requireFoundation({ ...row, wipe: 1, versionDays: true });
    }).toThrow("db:migrate");
  }
  expect(() => {
    requireFoundation({ tables: 15, sketches: 4, coverage: 1, wipe: 1, versionDays: false });
  }).toThrow("0036");
  expect(() => {
    requireFoundation({ tables: 15, sketches: 4, coverage: 1, wipe: 0, versionDays: true });
  }).toThrow("0036");
  requireFoundation({ tables: 15, sketches: 4, coverage: 1, wipe: 1, versionDays: true });
});
test("a fixed-argument migration subprocess never inherits ambient PG or dotenv overrides", () => {
  const base = mkdtempSync(join(tmpdir(), "analytics-cli-"));
  try {
    const bin = join(base, "node_modules", "drizzle-kit");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(base, ".env"), "DATABASE_URL=wrong\nPGPORT=1234\n");
    writeFileSync(
      join(bin, "bin.cjs"),
      `
 const {env,argv}=process
 require(${JSON.stringify(require.resolve("dotenv/config"))})
 if (argv.slice(2).join(" ")!=="migrate --config drizzle.config.ts" ||
 env.DATABASE_URL!=="test-only"||env.PGPORT||env.DOTENV_CONFIG_OVERRIDE||env.DOTENV_KEY)process.exit(1)
 `,
    );
    runKit(
      "migrate",
      "test-only",
      {
        PATH: process.env.PATH,
        PGPORT: "6432",
        DOTENV_KEY: "dummy",
        DOTENV_CONFIG_OVERRIDE: "false",
      },
      base,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// Kit introspects user-defined types as the bare UDT name. Its planner
// then tries to alter every existing HLL before creating a missing index.
test("development push refuses the migrated HLL catalog before any Kit child starts", async () => {
  const { generateMigration } = await import("drizzle-kit/api");
  const desired = JSON.parse(readFileSync("drizzle/meta/0033_snapshot.json", "utf8")) as {
    tables: Record<
      string,
      { columns: Record<string, { type: string }>; indexes: Record<string, unknown> }
    >;
  };
  const catalog = structuredClone(desired);
  for (const table of Object.values(catalog.tables))
    for (const column of Object.values(table.columns))
      if (column.type === "hll(11,5,0,1)") column.type = "hll";
  Reflect.deleteProperty(
    catalog.tables["public.analytics_counters_daily"].indexes,
    "analytics_daily_day",
  );
  const statements = await generateMigration(catalog, desired);
  const create = statements.findIndex((q) => q.includes('CREATE INDEX "analytics_daily_day"'));
  expect(create).toBeGreaterThan(0);
  expect(
    statements
      .slice(0, create)
      .filter((q) => q.includes("SET DATA TYPE") && q.includes('"hll(11,5,0,1)"')),
  ).toHaveLength(4);
  expect(() => parseOperation(["--mode=dev", "--action=push"], "test")).toThrow("db:migrate");
});

// Isolate the CLI and driver mocks from other suites. No shell, environment
// credentials, database or migration subprocess is used in this fixture.
test("fresh development bootstrap alone can migrate before a target marker exists", () => {
  const script = `
    import { mock, spyOn } from "bun:test";
    import * as child from "node:child_process";
    import assert from "node:assert/strict";
    const host = "ep-empty.region.neon.tech", project_id = "dev", branch_id = "br-empty";
    const id = [project_id, branch_id, "fixture", host].join("/");
    process.env.DATABASE_URL = "postgresql://user:dummy@" + host + "/fixture";
    process.env.ANALYTICS_DB_TARGET_ID = process.env.ANALYTICS_ALLOWED_DEV_TARGETS = id;
    let hasMeta = false, empty = true, marker = null, protectedBranch = false;
    let hll=false; let interrupted = false, journal = false, entries = 0;
    const writes = [];
    const fake={
      execFileSync(bin,args) {
        assert.equal(bin,"neon");
        return JSON.stringify({
          branch:{id:branch_id,project_id,name:"dev",default:false,protected:protectedBranch},
          endpoint:{host,branch_id,project_id,type:"read_write"},
          databases:[{branch_id,name:"fixture"}]
        });
      },
      spawnSync(bin,args) {
        assert.equal(args[1],"migrate");
        writes.push("migrate");
        if (interrupted) {
          empty=false;
          journal=true;
          return {status:1};
        }
        hasMeta=true;
        return {status:0};
      },
    };
    spyOn(child,"execFileSync").mockImplementation(fake.execFileSync);
    spyOn(child,"spawnSync").mockImplementation(fake.spawnSync);
    mock.module("@neondatabase/serverless",()=>({neon:()=>({async query(q) {
      if(q.includes("AS hll_ready"))return [{hll_ready:hll}];
      if(q.includes("to_regclass"))return [{db:"fixture",namespace:"public",marked_schema:hasMeta}];
      if(q.includes("FROM drizzle.__drizzle_migrations")) {
        assert.equal(journal,true);
        return [{empty:entries===0}];
      }
      if(q.includes("AS empty"))return [{empty,journal}];
      if(q.includes("AS sketches"))return [{tables:15,sketches:4,coverage:1,wipe:1,version_days:true}];
      if(q.includes("AS marker")){
        assert.ok(hasMeta,"queried meta before migration");
        return [{db:"fixture",marker,pin:null}];
      }
      if(q.startsWith("CREATE EXTENSION"))writes.push("extension");
      else if(q.includes("CREATE OR REPLACE FUNCTION docolin_search_tsv"))writes.push("search");
      else if(q.startsWith("INSERT INTO public.meta")){
        assert.equal(marker,null);
        writes.push("mark");
        marker=id;
      }else throw Error("unexpected query");
      return [];
    }})}));
    const {bootstrapDevelopment,verifyTarget,run}=await import("./scripts/verify-analytics-target");
    for (const action of ["migrate","bootstrap-dev-target","check"])
      await assert.rejects(verifyTarget("dev",action),/db-bootstrap/);
    protectedBranch=true;
    await assert.rejects(bootstrapDevelopment(),/not an allowed development/);
    protectedBranch=false;
    empty=false;
    await assert.rejects(bootstrapDevelopment(),/empty development/);
    assert.deepEqual(writes,[]);
    empty=true;
    await bootstrapDevelopment();
    assert.deepEqual(writes,["extension","search","migrate","mark"]);
    writes.length=0;
    await bootstrapDevelopment();
    assert.deepEqual(writes,["extension","search"]);
    writes.length=0;
    hasMeta=false;
    marker=null;
    interrupted=true;
    await assert.rejects(bootstrapDevelopment(),/Migration command failed/);
    assert.deepEqual(writes,["extension","search","migrate"]);
    writes.length=0;
    interrupted=false;
    entries=1;
    await assert.rejects(bootstrapDevelopment(),/empty development/);
    entries=0;
    journal=false; // unexpected relation, malformed table or detached sequence
    await assert.rejects(bootstrapDevelopment(),/empty development/);
    journal=true;
    for (const action of ["migrate","bootstrap-dev-target","check"])
      await assert.rejects(verifyTarget("dev",action),/db-bootstrap/);
    assert.deepEqual(writes,[]);
    await bootstrapDevelopment();
    assert.deepEqual(writes,["extension","search","migrate","mark"]);
    writes.length=0;
    await assert.rejects(run(["--mode=dev","--action=migrate"]),/HLL/);
    assert.deepEqual(writes,[]);
    hll=true;
    await run(["--mode=dev","--action=migrate"]);
    assert.deepEqual(writes,["migrate"]);
    writes.length=0;
    marker="different";
    await assert.rejects(bootstrapDevelopment(),/target mismatch/);
    await assert.rejects(verifyTarget("dev","bootstrap-dev-target"),/Incompatible marker/);
    assert.deepEqual(writes,[]);
  `;
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
    env: {},
    stderr: "pipe",
    stdout: "pipe",
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
