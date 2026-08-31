import { requireEnv } from "$lib/server/env";
import {
  DATASET_EVENTS,
  DATASET_UNIQUES,
  DIMENSIONS,
  isUniqueScope,
  type UniqueScope,
} from "$lib/analytics/events";
import { isoDay } from "$lib/analytics/partition-util";
import type { WaeCounterRow } from "$lib/analytics/counter-rollup";

export interface WaeUniqueRow {
  /**
   * Typed, not `string`. `storage.ts` routes a row by comparing this against the scope literals,
   * so an untyped one lets a renamed scope compile everywhere while its rows fall through every
   * branch. The sketches for that scope then stop being written, and the rollup's "reads but no
   * readers" alarm only fires when ALL of them are missing, so losing one of four is silent until
   * someone notices a chart has gone blank.
   */
  scope: UniqueScope;
  /** The subject the register belongs to: a doco for doco scope, a project for project scope. */
  subjectId: string;
  versionId: string;
  register: number;
  rank: number;
  /**
   * The largest sample interval behind this group. 1 means WAE returned every write. Above 1 it
   * sampled, and because the rank is a maximum rather than a sum there is no way to correct for
   * it: the resulting unique count is an undercount of unknown size.
   */
  sampleInterval: number;
}

interface WaeResponse {
  data?: unknown;
}

function assertDay(day: string): void {
  if (day.length !== 10 || day[4] !== "-" || day[7] !== "-" || !Number.isFinite(Date.parse(day))) {
    throw new Error(`invalid WAE rollup day: ${day}`);
  }
}

// Every query says `LIMIT ALL`. Cloudflare documents that spelling as "no restriction", which
// only means something if omitting LIMIT is restricted; a capped read would be folded into
// tables kept forever, with nothing failing.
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

/**
 * The blob slot and SQL alias of each dimension, generated from `DIMENSIONS`.
 *
 * Generated rather than written out, so a dimension appended to `DIMENSIONS` is selected as well
 * as written. See that list for what a mismatch costs.
 */
const COUNTER_COLUMNS = DIMENSIONS.map((dimension, index) => ({
  dimension,
  projection: `blob${String(index + 2)} AS ${snakeCase(dimension)}`,
  alias: snakeCase(dimension),
}));

function snakeCase(name: string): string {
  let out = "";
  for (const character of name) {
    const lower = character.toLowerCase();
    out += character === lower ? character : `_${lower}`;
  }
  return out;
}

export async function readCounterDay(day: string): Promise<WaeCounterRow[]> {
  const window = dayWindow(day);
  const aliases = COUNTER_COLUMNS.map((column) => column.alias).join(", ");
  const rows = await queryWae(`
    SELECT blob1 AS event,
           ${COUNTER_COLUMNS.map((column) => column.projection).join(", ")},
           SUM(_sample_interval) AS n
    FROM ${DATASET_EVENTS}
    WHERE timestamp >= toDateTime('${window.start}')
      AND timestamp < toDateTime('${window.end}')
    GROUP BY event, ${aliases}
    LIMIT ALL
    FORMAT JSON
  `);
  return rows.map((row) => ({
    ...Object.fromEntries(
      COUNTER_COLUMNS.map((column) => [column.dimension, text(row, column.alias)]),
    ),
    event: text(row, "event"),
    n: number(row, "n"),
  })) as WaeCounterRow[];
}

export async function readUniqueDay(day: string): Promise<WaeUniqueRow[]> {
  const window = dayWindow(day);
  const rows = await queryWae(`
    SELECT blob1 AS scope, blob2 AS subject_id, blob3 AS version_id,
           index1 AS register, MAX(double1) AS rank,
           MAX(_sample_interval) AS sample_interval
    FROM ${DATASET_UNIQUES}
    WHERE timestamp >= toDateTime('${window.start}')
      AND timestamp < toDateTime('${window.end}')
    GROUP BY scope, subject_id, version_id, register
    LIMIT ALL
    FORMAT JSON
  `);
  // Narrowed here rather than cast, because this is the only place an unknown scope can enter.
  // WAE returns whatever some deployed Worker wrote, including a scope this version has no branch
  // for, and a row that reaches storage.ts under an unrecognised scope is silently dropped there
  // instead. Dropping it here loses the same row and says so.
  const unknown = new Set<string>();
  const registers = rows.flatMap((row): WaeUniqueRow[] => {
    const scope = text(row, "scope");
    if (!isUniqueScope(scope)) {
      unknown.add(scope);
      return [];
    }
    return [
      {
        scope,
        subjectId: text(row, "subject_id"),
        versionId: text(row, "version_id"),
        register: number(row, "register"),
        rank: number(row, "rank"),
        sampleInterval: number(row, "sample_interval"),
      },
    ];
  });
  if (unknown.size > 0) {
    console.error(
      `Analytics uniques for ${day} carried scopes this build does not know: ${[...unknown].join(", ")}. Those readers are not counted.`,
    );
  }
  return registers;
}
