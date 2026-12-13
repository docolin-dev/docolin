import {
  isAccountId,
  isObjectIdHex,
  isResourceLabel,
} from "../src/lib/server/analytics/identifiers";
import { validDay } from "../src/lib/server/analytics/accumulator/storage";
import { z } from "zod";

const name = z.string().min(1);
const flag = z.enum(["true", "false"]);
const fields = z.object({
  versionId: name,
  doObjectIdHex: z.string().refine(isObjectIdHex),
  generationId: name,
  ingestStartDay: name.nullable(),
  initializedAt: name.nullable(),
  doEnvFenceOpId: z.null(),
  recoveryHoldOpId: z.null(),
});
const appSchema = fields.extend({
  dbTargetOk: z.literal(true),
  activeGenerationMatches: z.boolean().optional(),
  ingestEnabled: z.boolean(),
  doObjectIdPinned: z.boolean().nullable(),
});
const cronSchema = fields.extend({ cronEnabled: z.boolean() });
const opts = z.strictObject({
  "expect-target": name,
  "expect-docolin-version": name,
  "expect-cron-version": name,
  "expect-activated": flag,
  "expect-cron-enabled": flag.optional(),
});
export function parseDeployArgs(args: string[]) {
  const map = new Map<string, string>();
  for (const arg of args) {
    const i = arg.indexOf("=");
    const key = arg.slice(2, i);
    if (!arg.startsWith("--") || i < 3 || map.has(key)) throw Error("Invalid deployment argument");
    map.set(key, arg.slice(i + 1));
  }
  return opts.parse(Object.fromEntries(map));
}
type Settings = z.infer<typeof opts>;
export function validateHealth(app: unknown, cron: unknown, settings: Settings): void {
  const a = appSchema.parse(app),
    c = cronSchema.parse(cron);
  if (
    !Object.hasOwn(a, "doObjectIdPinned") ||
    a.doObjectIdPinned === false ||
    (settings["expect-activated"] === "true" &&
      (a.doObjectIdPinned !== true ||
        a.activeGenerationMatches !== true ||
        !a.ingestStartDay ||
        !validDay(a.ingestStartDay) ||
        a.ingestStartDay !== c.ingestStartDay)) ||
    a.versionId !== settings["expect-docolin-version"] ||
    c.versionId !== settings["expect-cron-version"] ||
    a.generationId !== c.generationId ||
    a.doObjectIdHex !== c.doObjectIdHex ||
    (settings["expect-cron-enabled"] !== undefined &&
      String(c.cronEnabled) !== settings["expect-cron-enabled"])
  )
    throw Error("Live deployment mismatch");
}
const deployments = z.object({
  deployments: z
    .array(z.object({ versions: z.array(z.object({ version_id: name, percentage: z.number() })) }))
    .nonempty(),
});
const version = z.object({
  id: name,
  resources: z.object({
    bindings: z.array(
      z.object({
        type: name,
        name: z.string().optional(),
        class_name: name.optional(),
        script_name: name.nullish(),
        namespace_id: name.optional(),
      }),
    ),
  }),
});

export function cronOrigin(input: string, subdomain: string): string {
  const expected = "https://docolin-cron." + subdomain + ".workers.dev";
  const url = new URL(input);
  if (
    !isResourceLabel(subdomain) ||
    url.origin !== expected ||
    !(input === expected || input === expected + "/")
  )
    throw Error("Noncanonical cron origin");
  return expected;
}
export async function verifyDeployment(settings: Settings | undefined): Promise<void> {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID,
    token = process.env.CLOUDFLARE_API_TOKEN;
  if (!account || !token || !isAccountId(account))
    throw Error("Cloudflare account configuration missing");
  async function cf(path: string): Promise<unknown> {
    const response = await fetch(
      "https://api.cloudflare.com/client/v4/accounts/" + account + "/workers/" + path,
      {
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) throw Error("Cloudflare lookup failed");
    return z.object({ success: z.literal(true), result: z.unknown() }).parse(await response.json())
      .result;
  }
  async function namespace(script: string, expected?: string): Promise<string> {
    const path = "scripts/" + script;
    const active = deployments.parse(await cf(path + "/deployments")).deployments[0].versions;
    if (
      active.length !== 1 ||
      active[0].percentage !== 100 ||
      (expected && active[0].version_id !== expected)
    )
      throw Error("Expected one serving version");
    const id = active[0].version_id;
    const release = version.parse(await cf(path + "/versions/" + encodeURIComponent(id)));
    const binding = release.resources.bindings.find((b) => b.name === "ANALYTICS_ACCUMULATOR");
    if (
      release.id !== id ||
      binding?.type !== "durable_object_namespace" ||
      binding.class_name !== "AnalyticsAccumulator" ||
      (binding.script_name ?? script) !== "docolin-cron" ||
      !binding.namespace_id
    )
      throw Error("Incorrect accumulator binding");
    return binding.namespace_id;
  }
  const cron = await namespace("docolin-cron", settings?.["expect-cron-version"]);
  if (!settings) return;
  if (cron !== (await namespace("docolin", settings["expect-docolin-version"])))
    throw Error("Namespace mismatch");
  const { subdomain } = z.object({ subdomain: name }).parse(await cf("subdomain"));
  const origin = cronOrigin(process.env.ANALYTICS_CRON_HEALTH_URL ?? "", subdomain);
  const secret = process.env.CRON_SECRET;
  if (!secret) throw Error("Missing CRON_SECRET");
  async function health(url: string, expected?: string): Promise<unknown> {
    const headers = new Headers({ Authorization: "Bearer " + secret, "Cache-Control": "no-cache" });
    if (expected) headers.set("X-Expected-Db-Target-Id", expected);
    const res = await fetch(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (res.status !== 200 || !res.headers.get("cache-control")?.includes("no-store"))
      throw Error("Health probe failed");
    return res.json();
  }
  validateHealth(
    await health("https://docolin.com/api/cron/analytics-health", settings["expect-target"]),
    await health(origin + "/health/analytics-do"),
    settings,
  );
}

if (import.meta.main) {
  console.error(
    "Run scripts/verify-analytics-target.ts with --phase=preflight or --phase=post-deploy.",
  );
  process.exitCode = 1;
}
