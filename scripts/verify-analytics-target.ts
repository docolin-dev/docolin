import { isResourceLabel } from "../src/lib/server/analytics/identifiers";
import { verifyDeployment, parseDeployArgs } from "./analytics-deployment";
import { readFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { neon } from "@neondatabase/serverless";
import { targetFor, assertAnalyticsDbTarget } from "../src/lib/server/analytics/db-target";

function requireValue(name: string): string {
  const value = process.env[name];
  if (!value) throw Error("Missing " + name);
  return value;
}

export function sanitizeEnv(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env))
    if (name.startsWith("PG") || name.startsWith("DOTENV_CONFIG_") || name === "DOTENV_KEY")
      delete env[name];
  env.DOTENV_CONFIG_PATH = process.platform === "win32" ? "NUL" : "/dev/null";
}

function api(path: string): unknown {
  return JSON.parse(
    execFileSync("neon", ["api", path, "--no-analytics", "-o", "json"], {
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}
interface Branch {
  id: string;
  project_id: string;
  name: string;
  default: boolean;
  protected: boolean;
}
interface Endpoint {
  host: string;
  branch_id: string;
  project_id: string;
  type: string;
}
export function verifyControlPlane(
  id: string,
  endpoint: Endpoint,
  branch: Branch,
  allowed: string[],
  mode: "dev" | "production",
): void {
  const [project, branchId, , host] = id.split("/");
  if (
    endpoint.host !== host ||
    endpoint.branch_id !== branchId ||
    endpoint.project_id !== project ||
    endpoint.type !== "read_write" ||
    branch.id !== branchId ||
    branch.project_id !== project ||
    !branch.name
  )
    throw Error("Neon ownership mismatch");
  if (mode === "dev") {
    if (
      !allowed.includes(id) ||
      branch.default !== false ||
      branch.protected !== false ||
      ["main", "production", "prod"].includes(branch.name.trim().toLowerCase())
    )
      throw Error("Target is not an allowed development branch");
  } else if (allowed.length || branch.default !== true)
    throw Error("Expected the default production branch");
}

async function inspectTarget(mode: "dev" | "production", expected?: string) {
  sanitizeEnv(process.env);
  const id = requireValue("ANALYTICS_DB_TARGET_ID");
  const allowed =
    process.env.ANALYTICS_ALLOWED_DEV_TARGETS?.split(",")
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
  if (mode === "production" && expected !== id) throw Error("Explicit target required");
  const t = targetFor(requireValue("DATABASE_URL"), id);
  const [project, branchId] = id.split("/");
  const compute = t.canonicalEndpointHost.split(".")[0];
  if (
    ![project, branchId, compute].every(isResourceLabel) ||
    !compute.startsWith("ep-") ||
    !t.canonicalEndpointHost.endsWith(".neon.tech")
  )
    throw Error("Invalid Neon identifiers");
  const { endpoint } = api("/projects/" + project + "/endpoints/" + compute) as {
    endpoint: Endpoint;
  };
  const { branch } = api("/projects/" + project + "/branches/" + branchId) as { branch: Branch };
  verifyControlPlane(id, endpoint, branch, allowed, mode);
  const { databases } = api("/projects/" + project + "/branches/" + branchId + "/databases") as {
    databases: { branch_id: string; name: string }[];
  };
  if (!databases.some((db) => db.branch_id === branchId && db.name === t.databaseName))
    throw Error("Database does not belong to target");
  const sql = neon(t.verifiedDatabaseUrl, {
    fetchOptions: { redirect: "error", signal: AbortSignal.timeout(15000) },
  });
  const [found] = await sql.query(
    "SELECT current_database() AS db, current_schema() AS namespace, to_regclass('public.meta') IS NOT NULL AS marked_schema",
  );
  if (
    found.db !== t.databaseName ||
    found.namespace !== "public" ||
    typeof found.marked_schema !== "boolean"
  )
    throw Error("Database mismatch");
  console.info(
    "Verified Neon",
    project,
    branch.name,
    branchId,
    t.databaseName,
    t.canonicalEndpointHost,
  );
  return { t, sql, id, hasMeta: found.marked_schema === true };
}

export async function verifyTarget(
  mode: "dev" | "production",
  action: string,
  expected?: string,
): Promise<string> {
  const { t, sql, id, hasMeta } = await inspectTarget(mode, expected);
  if (!hasMeta)
    throw Error(
      mode === "dev"
        ? "Missing public.meta. For a new empty development database run bun scripts/db-bootstrap.ts first."
        : "Missing public.meta.",
    );
  const [found] = await sql.query(
    "SELECT (SELECT value FROM public.meta WHERE key='db_target_id') AS marker",
  );
  if (action === "bootstrap-dev-target" || action === "bootstrap-production-target") {
    if (
      action !== "bootstrap-" + mode + "-target" ||
      (found.marker !== null && found.marker !== id)
    )
      throw Error("Incompatible marker or mode");
    await sql.query(
      "INSERT INTO public.meta(key,value) SELECT 'db_target_id',$1 WHERE current_database()=$2 ON CONFLICT DO NOTHING",
      [id, t.databaseName],
    );
  } else if (
    mode === "production" &&
    (action === "migrate" || action === "preflight") &&
    found.marker === null
  ) {
    return t.verifiedDatabaseUrl;
  }
  await assertAnalyticsDbTarget(t.verifiedDatabaseUrl, id);
  return t.verifiedDatabaseUrl;
}
// Only the explicit development bootstrap may run before migration 0019
// creates public.meta. No generic migration or test gets an unmarked URL.
function requireEmptyDevelopmentDatabase(empty: unknown): void {
  if (empty !== true)
    throw Error(
      "Fresh bootstrap requires an empty development database. Existing databases must have a verified target marker.",
    );
}

// pg_get_expr qualifies regclass names only when the schema is outside search_path.
export const journalSequenceDefault = `pg_get_expr(adbin,adrelid)=format('nextval(%L::regclass)',s.oid::regclass::text)`;

export async function bootstrapDevelopment(): Promise<void> {
  const { t, sql, hasMeta, id } = await inspectTarget("dev");
  if (hasMeta) {
    await assertAnalyticsDbTarget(t.verifiedDatabaseUrl, id);
  } else {
    // Drizzle commits its journal DDL before opening the migration transaction.
    // A rollback can leave exactly this SERIAL-backed table and owned sequence.
    const [inventory] = await sql.query(`WITH objects AS (
      SELECT c.*, n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema')
        AND n.nspname !~ '^pg_' AND c.relkind IN ('r','p','f','v','m','S')
        AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
    )
    SELECT NOT EXISTS (SELECT FROM objects) AS empty,
      (SELECT count(*) FROM objects)=2 AND EXISTS (
        SELECT FROM objects t JOIN objects s ON t.relnamespace=s.relnamespace
        WHERE t.nspname='drizzle' AND t.relname='__drizzle_migrations' AND t.relkind='r'
          AND s.relname='__drizzle_migrations_id_seq' AND s.relkind='S'
          AND t.relpersistence='p' AND s.relpersistence='p'
          AND NOT (t.relrowsecurity OR t.relhassubclass OR t.relhastriggers OR t.relhasrules)
          AND t.relnatts=3
          AND EXISTS (SELECT FROM pg_constraint WHERE conrelid=t.oid AND contype='p' AND conkey=ARRAY[1]::smallint[])
          AND NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid=t.oid AND contype NOT IN ('p','n'))
          AND NOT EXISTS (SELECT FROM pg_index WHERE indrelid=t.oid AND NOT indisprimary)
          AND EXISTS (SELECT FROM pg_sequence WHERE seqrelid=s.oid AND seqtypid='integer'::regtype
            AND seqstart=1 AND seqincrement=1 AND seqmin=1 AND seqmax=2147483647 AND NOT seqcycle)
          AND EXISTS (SELECT FROM pg_depend WHERE classid='pg_class'::regclass AND objid=s.oid
            AND refclassid='pg_class'::regclass AND refobjid=t.oid AND refobjsubid=1 AND deptype='a')
          AND (SELECT count(*) FROM pg_attribute a WHERE a.attrelid=t.oid AND NOT a.attisdropped
            AND (a.attnum,a.attname,a.atttypid,a.attnotnull,a.atthasdef) IN (
              (1,'id','integer'::regtype,true,true),
              (2,'hash','text'::regtype,true,false),
              (3,'created_at','bigint'::regtype,false,false)
            ))=3
          AND EXISTS (SELECT FROM pg_attrdef WHERE adrelid=t.oid AND adnum=1
            AND ${journalSequenceDefault})
      ) AS journal`);
    // Refer to the table only after checking its structure and ownership.
    if (inventory.journal === true) {
      const [journal] = await sql.query(
        "SELECT NOT EXISTS (SELECT FROM drizzle.__drizzle_migrations) AS empty",
      );
      requireEmptyDevelopmentDatabase(journal.empty);
    } else {
      requireEmptyDevelopmentDatabase(inventory.empty);
    }
  }
  const searchFunction = readFileSync(new URL("./docolin-search.sql", import.meta.url), "utf8");
  await sql.query("CREATE EXTENSION IF NOT EXISTS hll");
  await sql.query(searchFunction);
  if (!hasMeta) {
    runKit("migrate", t.verifiedDatabaseUrl);
    await verifyFoundation(t.verifiedDatabaseUrl);
    await verifyTarget("dev", "bootstrap-dev-target");
  }
}
export async function run(argv: string[]): Promise<void> {
  const [modeArg, ...args] = argv;
  if (modeArg === "--phase=preflight" && !args.length) {
    await verifyTarget("production", "preflight", requireValue("ANALYTICS_DB_TARGET_ID"));
    return verifyDeployment(undefined);
  }
  if (modeArg === "--phase=post-deploy") {
    const settings = parseDeployArgs(args);
    await verifyTarget("production", "post-deploy", settings["expect-target"]);
    return verifyDeployment(settings);
  }
  const { mode, action } = parseOperation(argv, process.env.ANALYTICS_DB_TARGET_ID ?? "");
  const id = requireValue("ANALYTICS_DB_TARGET_ID");
  const verified = await verifyTarget(mode, action, mode === "production" ? id : undefined);
  if (action !== "migrate") return;
  const client = neon(verified, {
    fetchOptions: { redirect: "error", signal: AbortSignal.timeout(10000) },
  });
  const [row] = await client.query(`select
    to_regtype('hll') is not null and to_regprocedure('hll_empty(integer,integer,bigint,integer)') is not null AS hll_ready`);
  if (row.hll_ready !== true)
    throw Error("Missing HLL prerequisite. Install the hll extension before migrating.");
  runKit(action, verified);
  await verifyFoundation(verified);
}

export function parseOperation(
  argv: string[],
  id: string,
): { mode: "dev" | "production"; action: string } {
  const [modeArg, ...args] = argv;
  const mode =
    modeArg === "--mode=dev" ? "dev" : modeArg === "--mode=production" ? "production" : null;
  const expected = mode === "production" ? args.shift() : undefined;
  const [actionArg, ...rest] = args;
  if (!mode || !actionArg?.startsWith("--action=")) throw Error("Expected mode and action");
  const action = actionArg.slice(9);

  if (mode === "dev") {
    // This Kit introspects every HLL as a bare UDT, then plans invalid
    // quoted ALTERs even on migrated databases. It can exit zero on failure.
    if (action === "push")
      throw Error("db:push cannot safely apply this HLL schema. Use db:migrate instead.");
    if (rest.length || !["migrate", "bootstrap-dev-target", "check"].includes(action))
      throw Error("Unexpected development arguments");
  } else if (
    !["migrate", "bootstrap-production-target"].includes(action) ||
    rest.length !== 1 ||
    expected !== "--expect-target=" + id ||
    rest[0] !== "--confirm-production=" + id
  )
    throw Error("Operator confirmation required");
  return { mode, action };
}

export function runKit(
  action: "migrate",
  verified: string,
  source: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): void {
  const env = { ...source, DATABASE_URL: verified };
  sanitizeEnv(env);
  const child = spawnSync(
    "node",
    ["node_modules/drizzle-kit/bin.cjs", action, "--config", "drizzle.config.ts"],
    { stdio: "inherit", env, cwd },
  );
  if (child.status !== 0) throw Error("Migration command failed");
}

const tables = [
  "analytics_breakdown_snapshots",
  "analytics_canary_failures",
  "analytics_counters_daily",
  "analytics_days",
  "analytics_dominance_bounds",
  "analytics_flush_counters_stage",
  "analytics_flush_hll_stage",
  "analytics_flush_progress",
  "analytics_recovery_ops",
  "analytics_totals",
  "analytics_uniques_daily",
  "analytics_uniques_yearly",
  "analytics_years",
  "pango_history",
  "pango_observation_days",
];
export const rollupUpdateTables = [
  "analytics_totals",
  "analytics_uniques_yearly",
  "analytics_dominance_bounds",
  "analytics_breakdown_snapshots",
];
export function requireFoundation(row: {
  tables: unknown;
  sketches: unknown;
  coverage: unknown;
  wipe: unknown;
  versionDays: unknown;
  updateSpace: unknown;
}): void {
  if (
    row.tables !== tables.length ||
    row.sketches !== 4 ||
    row.coverage !== 1 ||
    row.wipe !== 1 ||
    row.versionDays !== true ||
    row.updateSpace !== rollupUpdateTables.length
  )
    throw Error(
      "Incomplete analytics schema. Use db:migrate with the hll extension installed and verify migrations 0033 through 0037.",
    );
}
export async function verifyFoundation(verified: string): Promise<void> {
  const client = neon(verified, {
    fetchOptions: { redirect: "error", signal: AbortSignal.timeout(10000) },
  });
  const [row] = await client.query(
    `
 SELECT count(distinct t.oid)::int AS tables,
   count(distinct t.oid) filter (where t.relname=any($2::text[])
     and 'fillfactor=50'=any(t.reloptions))::int as update_space,
   exists(select from pg_constraint where conrelid='public.analytics_counters_daily'::regclass
    and conname='analytics_daily_subject_v2' and contype='c' and convalidated) as version_days,
   count(*) filter (where t.relname='analytics_flush_progress' and a.attname='retained_coverage'
     and a.atttypid='jsonb'::regtype and not a.attnotnull)::int AS coverage,
   count(*) filter (where t.relname='analytics_flush_progress' and a.attname='wipe_confirmed'
     and a.atttypid='boolean'::regtype and a.attnotnull
     and exists(select from pg_attrdef d where d.adrelid=t.oid and d.adnum=a.attnum
       and pg_get_expr(d.adbin,d.adrelid)='false'))::int as wipe,
   count(*) filter (where (t.relname,a.attname) in (
     ('analytics_breakdown_snapshots','cohort_sketch'),('analytics_flush_hll_stage','sketch'),
     ('analytics_uniques_daily','sketch'),('analytics_uniques_yearly','sketch'))
     and format_type(a.atttypid,a.atttypmod)='hll(11,5,0,1)')::int AS sketches
 FROM pg_class t JOIN pg_attribute a ON a.attrelid=t.oid
 WHERE t.relnamespace='public'::regnamespace AND t.relkind='r' AND t.relname=ANY($1::text[])
 AND a.attnum>0 AND NOT a.attisdropped`,
    [tables, rollupUpdateTables],
  );
  requireFoundation({
    tables: row.tables,
    sketches: row.sketches,
    coverage: row.coverage,
    wipe: row.wipe,
    versionDays: row.version_days,
    updateSpace: row.update_space,
  });
}
if (import.meta.main)
  await run(process.argv.slice(2)).catch((error: unknown) => {
    console.error(
      error instanceof Error && error.constructor === Error && !error.message.includes("://")
        ? error.message
        : "Analytics verification failed",
    );
    process.exitCode = 1;
  });
