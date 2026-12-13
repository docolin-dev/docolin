import { expect, test } from "bun:test";
import { Client, neon } from "@neondatabase/serverless";
import { parseDatabaseUrl, targetFor } from "./db-target";
import { networkPrefix, connectingNetwork } from "./network-prefix";
import { parse as parseOperator } from "./operator";
import { parseRollup } from "./rollup";
import { canSupersede, completionPlan } from "./recovery";
import { coverage } from "./settle";
import { foldSketch, validateSketch } from "./accumulator/hll";
import { verifyControlPlane, sanitizeEnv } from "../../../../scripts/verify-analytics-target";
import {
  parseDeployArgs,
  validateHealth,
  cronOrigin,
} from "../../../../scripts/analytics-deployment";

const host = "ep-test.region.neon.tech";
const target = "project/br-test/db/" + host;
test("URL validation pins both driver constructors to the selected database", () => {
  const old = process.env.PGPORT;
  try {
    process.env.PGPORT = "6432";
    for (const site of [host, host.replace("ep-test", "ep-test-pooler")]) {
      const t = targetFor("postgresql://a:b%3Ac@" + site + "/db?sslmode=require", target);
      expect(t.canonicalEndpointHost).toBe(host);
      const client = new Client({ connectionString: t.verifiedDatabaseUrl });
      expect(client.port).toBe(5432);
      expect(client.host).toBe(site);
      expect(client.database).toBe("db");
      expect(client.password).toBe("b:c");
      expect(typeof neon(t.verifiedDatabaseUrl)).toBe("function");
    }
  } finally {
    if (old === undefined) delete process.env.PGPORT;
    else process.env.PGPORT = old;
  }
  for (const raw of [
    "a@host/db",
    "a:@host/db",
    ":b@host/db",
    "a%3Ab:b@host/db",
    "a:b@host:5433/db",
    "a:b@host,host2/db",
    "a:b@host/db/other",
    "a:b@host/db%2Fother",
    "a:b@host/db?application_name=my app",
    "a:b@host/db?application_name=example%ZZ",
    "a:b@host/db?x=%00",
    "a:b@host/db\u00a0",
    "a:b@host/db\u007f",
    "a:b@host\\other/db",
    "a:b@host/db?h%6fst=foo",
    "a:b@host/db?OPTIONS=x",
  ])
    expect(() => parseDatabaseUrl("postgresql://" + raw)).toThrow();
});

test("control plane ownership and allowlist must agree even for an unprotected branch", () => {
  const branch = {
    project_id: "project",
    id: "br-test",
    name: "dev",
    default: false,
    protected: false,
  };
  const endpoint = { project_id: "project", branch_id: branch.id, host, type: "read_write" };
  verifyControlPlane(target, endpoint, branch, [target], "dev");
  for (const change of [
    { default: true },
    { protected: true },
    { name: "Production" },
    { id: "br-other" },
    { project_id: "other" },
  ])
    expect(() => {
      verifyControlPlane(target, endpoint, { ...branch, ...change }, [target], "dev");
    }).toThrow();
  expect(() => {
    verifyControlPlane(target, endpoint, branch, [], "dev");
  }).toThrow();
  expect(() => {
    verifyControlPlane(target, { ...endpoint, host: "other" }, branch, [target], "dev");
  }).toThrow();
  const env: NodeJS.ProcessEnv = {
    PGPORT: "6432",
    PGUSER: "a",
    DOTENV_CONFIG_OVERRIDE: "false",
    DOTENV_KEY: "x",
    KEEP: "yes",
  };
  sanitizeEnv(env);
  expect(env).toEqual({
    DOTENV_CONFIG_PATH: process.platform === "win32" ? "NUL" : "/dev/null",
    KEEP: "yes",
  });
});

test("post-deploy checks require an explicit activation flag and a typed pin", () => {
  const args = ["--expect-target=test", "--expect-docolin-version=a", "--expect-cron-version=b"];
  expect(() => parseDeployArgs(args)).toThrow();
  const settings = parseDeployArgs([...args, "--expect-activated=false"]);
  const common = {
    generationId: "g",
    doObjectIdHex: "a".repeat(64),
    doEnvFenceOpId: null,
    recoveryHoldOpId: null,
    initializedAt: "2026-01-01",
    ingestStartDay: null,
  };
  const app = { ...common, dbTargetOk: true, versionId: "a", ingestEnabled: false };
  const cron = { ...common, versionId: "b", cronEnabled: false };
  validateHealth({ ...app, doObjectIdPinned: null }, cron, settings);
  for (const pin of [false, undefined, "false", 1])
    expect(() => {
      validateHealth({ ...app, doObjectIdPinned: pin }, cron, settings);
    }).toThrow();
  expect(() => {
    validateHealth(app, cron, settings);
  }).toThrow();
  expect(() => {
    validateHealth({ ...app, doObjectIdPinned: null }, cron, {
      ...settings,
      "expect-activated": "true",
    });
  }).toThrow();
  expect(() => {
    validateHealth({ ...app, doObjectIdPinned: true }, { ...cron, doEnvFenceOpId: "a" }, settings);
  }).toThrow();
  for (const doObjectIdHex of ["a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64)]) {
    expect(() => {
      validateHealth(
        { ...app, doObjectIdPinned: true, doObjectIdHex },
        { ...cron, doObjectIdHex },
        settings,
      );
    }).toThrow();
  }
  const origin = "https://docolin-cron.example-2.workers.dev";
  expect(cronOrigin(origin + "/", "example-2")).toBe(origin);
  for (const label of ["", "not.valid", "not_valid"])
    expect(() => cronOrigin("https://docolin-cron." + label + ".workers.dev", label)).toThrow();
  expect(() => cronOrigin("https://abc-docolin-cron.example.workers.dev", "example")).toThrow();
});

test("address families, IPv6 prefixes and pseudo IPv4 overwrite", () => {
  for (const ip of ["192.0.2.1", "::ffff:192.0.2.1", "::ffff:c000:0201"])
    expect(networkPrefix(ip)).toBe("v4:192.0.2.1");
  expect(networkPrefix("2001:db8::1")).toBe(networkPrefix("2001:DB8:0:0:abcd::2"));
  expect(networkPrefix("2001:db8::1")).not.toBe(networkPrefix("2001:db8:0:1::1"));
  for (const ip of [null, "", "001.2.3.4", "::1::1", "::ffff:1.2.3.256", "abcd:0"])
    expect(networkPrefix(ip)).toBeNull();
  const headers = new Headers({
    "CF-Connecting-IP": "240.0.0.1",
    "CF-Connecting-IPv6": "2001:db8::1",
  });
  expect(connectingNetwork(headers, true)).toBe("v6:2001:db8:0:0");
  expect(connectingNetwork(headers)).toBe("v4:240.0.0.1");
});

test("513th register promotes the sparse sketch and unchanged ranks do no work", () => {
  let blob: Uint8Array = new Uint8Array([1]);
  for (let i = 511; i >= 0; i--) blob = foldSketch(blob, "k", { index: i, rank: 2 }) ?? blob;
  expect(blob.length).toBe(1537);
  expect(foldSketch(blob, "k", { index: 0, rank: 1 })).toBeNull();
  const dense = foldSketch(blob, "k", { index: 2047, rank: 31 });
  expect(dense?.length).toBe(2049);
  expect(dense?.[512]).toBe(2);
  expect(dense?.[2048]).toBe(31);
  for (const raw of [
    [],
    [2],
    [1, 0, 0],
    [1, 0, 1, 1, 0, 1, 1],
    [1, 0, 2, 1, 0, 1, 1],
    [1, 8, 0, 1],
    [1, 0, 0, 32],
  ])
    expect(() => {
      validateSketch(new Uint8Array(raw), "k");
    }).toThrow();
});

test("browser outages survive MCP-only evidence, while missing probes alone never lose a day", () => {
  const stage = {
    cappedClasses: [],
    ingestSlotsLo: 0n,
    ingestSlotsHi: 0n,
    browserIngestSlotsLo: 0n,
    browserIngestSlotsHi: 0n,
    canarySlotsLo: 0n,
    canarySlotsHi: 0n,
  };
  const failed = new Map(Array.from({ length: 8 }, (_, i) => [i + 44, "disabled"] as const));
  expect(coverage(stage, failed).lost).toBe(true);
  expect(coverage({ ...stage, ingestSlotsHi: 1n }, failed).lost).toBe(false);
  expect(coverage(stage, new Map())).toMatchObject({
    lost: false,
    unverified: 96,
    degraded: ["ingest_unverified"],
  });
  const web = new Map([[95, "token_secret_unconfigured"]]);
  expect(coverage({ ...stage, ingestSlotsHi: 1n << 47n }, web).failed).toBe(1);
  expect(coverage({ ...stage, canarySlotsHi: 1n << 47n }, web).failed).toBe(0);
});

test("only compatible owners can supersede a held op, including after generation drift", () => {
  for (const fence of [null, "A", "B", "C"])
    for (const hold of [null, "A", "B", "C"])
      for (const saved of [null, { generationId: "g" }, { generationId: "old" }]) {
        const evidence = {
          doEnvFenceOpId: fence,
          recoveryHoldOpId: hold,
          currentGenerationId: "g",
          saved,
        };
        const allowed =
          hold !== "C" && (fence === "B" || (fence === null && saved?.generationId === "old"));
        expect(canSupersede("A", "B", evidence)).toBe(allowed);
        expect(canSupersede("A", "A", evidence)).toBe(false);
      }
  const day = "2026-12-01";
  for (const enabled of [null, "true", "false"])
    for (const start of [null, day])
      expect(
        completionPlan(day, { enabled, start, analyticsStart: day, generationStart: null }, false)
          .status,
      ).toBe(enabled === null && start === null ? "ready" : "breakdowns_config_mismatch");
});

test("request parsers reject invalid schedules, operation IDs and self-supersession", async () => {
  const request = (data: unknown): Request =>
    new Request("https://example.test", { method: "POST", body: JSON.stringify(data) });
  for (const scheduledStartedAtMs of [undefined, 0, -1, 0.5, 2 ** 53, "1"])
    expect(parseRollup(request({ scheduledStartedAtMs }))).rejects.toThrow();
  expect(await parseRollup(request({ manual: true }))).toEqual({ manual: true });
  for (const action of ["begin_recovery", "reassert_hold", "complete_recovery"])
    for (const opId of ["", " ", " C "])
      expect(parseOperator(request({ action, opId }))).rejects.toThrow();
  const opId = crypto.randomUUID();
  expect(
    parseOperator(request({ action: "begin_recovery", opId, supersedeHeldOpId: opId })),
  ).rejects.toThrow();
  const recovery = {
    action: "begin_recovery",
    opId,
    expectedDoObjectIdHex: "a0".repeat(32),
  } as const;
  expect(await parseOperator(request(recovery))).toEqual(recovery);
  for (const expectedDoObjectIdHex of ["A".repeat(64), "0".repeat(63), "g".repeat(64)])
    expect(parseOperator(request({ ...recovery, expectedDoObjectIdHex }))).rejects.toThrow();
  expect(await parseOperator(request({ action: "begin_recovery", opId }))).toEqual({
    action: "begin_recovery",
    opId,
  });
});

test("activated deployments require a matching live start and persistent generation", () => {
  const settings = parseDeployArgs([
    "--expect-target=test",
    "--expect-docolin-version=a",
    "--expect-cron-version=b",
    "--expect-activated=true",
  ]);
  const base = {
    generationId: "new",
    doObjectIdHex: "b".repeat(64),
    doEnvFenceOpId: null,
    recoveryHoldOpId: null,
    initializedAt: "2026-01-01T00:00:00Z",
    ingestStartDay: "2026-01-02",
  };
  const app = {
    ...base,
    dbTargetOk: true,
    versionId: "a",
    ingestEnabled: false,
    doObjectIdPinned: true,
    activeGenerationMatches: true,
  };
  const cron = { ...base, versionId: "b", cronEnabled: false };
  validateHealth(app, cron, settings);
  for (const day of [null, "bad", "2026-02-30"]) {
    expect(() => {
      validateHealth({ ...app, ingestStartDay: day }, { ...cron, ingestStartDay: day }, settings);
    }).toThrow();
  }
  expect(() => {
    validateHealth({ ...app, activeGenerationMatches: false }, cron, settings);
  }).toThrow();
  expect(() => {
    validateHealth(app, { ...cron, ingestStartDay: "2026-01-03" }, settings);
  }).toThrow();
});
