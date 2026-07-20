import { requireEnv } from "$lib/server/env";
import { DATASET_EVENTS, DATASET_UNIQUES } from "$lib/analytics/events";
import { isoDay } from "$lib/analytics/partition-util";
import type { WaeCounterRow } from "$lib/analytics/counter-rollup";

export interface WaeUniqueRow {
  scope: string;
  docoId: string;
  versionId: string;
  register: number;
  rank: number;
}

interface WaeResponse {
  data?: unknown;
}

function assertDay(day: string): void {
  if (day.length !== 10 || day[4] !== "-" || day[7] !== "-" || !Number.isFinite(Date.parse(day))) {
    throw new Error(`invalid WAE rollup day: ${day}`);
  }
}

async function queryWae(query: string): Promise<Record<string, unknown>[]> {
  const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID");
  const token = requireEnv("CLOUDFLARE_ANALYTICS_TOKEN");
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
      body: query,
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `Analytics Engine SQL failed (${String(response.status)}): ${body.slice(0, 300)}`,
    );
  }

  let payload: WaeResponse;
  try {
    // The SQL API can return a non-JSON proxy error even with a successful HTTP
    // status, so parsing remains an explicit fallible boundary.
    payload = (await response.json()) as WaeResponse;
  } catch {
    throw new Error("Analytics Engine SQL returned invalid JSON");
  }
  if (!Array.isArray(payload.data)) throw new Error("Analytics Engine SQL response has no data");
  return payload.data.filter(
    (row): row is Record<string, unknown> => typeof row === "object" && row !== null,
  );
}

function text(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

function number(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function dayWindow(day: string): { start: string; end: string } {
  assertDay(day);
  const end = isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000));
  return { start: `${day} 00:00:00`, end: `${end} 00:00:00` };
}

export async function readCounterDay(day: string): Promise<WaeCounterRow[]> {
  const window = dayWindow(day);
  const rows = await queryWae(`
    SELECT blob1 AS event, blob2 AS doco_id, blob3 AS project_id,
           blob4 AS surface, blob5 AS ua_class, blob6 AS bot_family,
           blob7 AS tool, blob8 AS client_family, blob9 AS host,
           blob10 AS bucket, blob11 AS country, blob12 AS locale,
           blob13 AS version_id,
           SUM(_sample_interval) AS n
    FROM ${DATASET_EVENTS}
    WHERE timestamp >= toDateTime('${window.start}')
      AND timestamp < toDateTime('${window.end}')
    GROUP BY event, doco_id, project_id, surface, ua_class, bot_family,
             tool, client_family, host, bucket, country, locale, version_id
    FORMAT JSON
  `);
  return rows.map((row) => ({
    event: text(row, "event"),
    docoId: text(row, "doco_id"),
    projectId: text(row, "project_id"),
    surface: text(row, "surface"),
    uaClass: text(row, "ua_class"),
    botFamily: text(row, "bot_family"),
    tool: text(row, "tool"),
    clientFamily: text(row, "client_family"),
    host: text(row, "host"),
    bucket: text(row, "bucket"),
    country: text(row, "country"),
    locale: text(row, "locale"),
    versionId: text(row, "version_id"),
    n: number(row, "n"),
  }));
}

export async function readUniqueDay(day: string): Promise<WaeUniqueRow[]> {
  const window = dayWindow(day);
  const rows = await queryWae(`
    SELECT blob1 AS scope, blob2 AS doco_id, blob3 AS version_id,
           index1 AS register, MAX(double1) AS rank
    FROM ${DATASET_UNIQUES}
    WHERE timestamp >= toDateTime('${window.start}')
      AND timestamp < toDateTime('${window.end}')
    GROUP BY scope, doco_id, version_id, register
    FORMAT JSON
  `);
  return rows.map((row) => ({
    scope: text(row, "scope"),
    docoId: text(row, "doco_id"),
    versionId: text(row, "version_id"),
    register: number(row, "register"),
    rank: number(row, "rank"),
  }));
}
