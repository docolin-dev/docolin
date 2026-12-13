import { neon } from "@neondatabase/serverless";

export interface DatabaseTarget {
  verifiedDatabaseUrl: string;
  canonicalEndpointHost: string;
  databaseName: string;
  effectivePort: "5432";
}
const forbidden = new Set([
  "host",
  "hostaddr",
  "port",
  "dbname",
  "database",
  "options",
  "service",
  "connectionstring",
  "user",
  "password",
]);
function invalid(): never {
  throw Error("Invalid analytics database URL");
}

function checkEncoding(input: string): void {
  if (input.includes("\\") || input.includes("%00")) invalid();
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 33 || code === 127 || !input[i].trim()) invalid();
    if (
      input[i] === "%" &&
      (input.slice(i + 1, i + 3).length !== 2 ||
        Array.from(input.slice(i + 1, i + 3)).some(
          (c) => !"0123456789abcdef".includes(c.toLowerCase()),
        ))
    )
      invalid();
  }
}

// Parse before constructing either Neon driver. Do not include credentials in diagnostics.
export function parseDatabaseUrl(input: string): DatabaseTarget {
  try {
    checkEncoding(input);
    const url = new URL(input);
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      !input.startsWith(url.protocol + "//")
    )
      invalid();
    const [authority, db, ...extra] = input
      .slice(url.protocol.length + 2)
      .split("?")[0]
      .split("#")[0]
      .split("/");
    if (
      !db ||
      extra.length > 0 ||
      db.includes("%") ||
      url.pathname !== "/" + db ||
      authority.includes(",")
    )
      invalid();
    const user = decodeURIComponent(url.username);
    if (!user || user.includes(":") || !decodeURIComponent(url.password)) invalid();
    const host = url.hostname.toLowerCase();
    const rawHost = authority.slice(authority.lastIndexOf("@") + 1).toLowerCase();
    if (
      !host ||
      !(rawHost === host || rawHost === host + ":5432") ||
      !host
        .split(".")
        .every(
          (label) =>
            label &&
            Array.from(label).every((c) => "abcdefghijklmnopqrstuvwxyz0123456789-".includes(c)),
        )
    )
      invalid();
    for (const key of url.searchParams.keys()) if (forbidden.has(key.toLowerCase())) invalid();
    url.hostname = host;
    url.port = "5432";
    checkEncoding(url.href);
    const labels = host.split(".");
    if (labels[0].endsWith("-pooler")) labels[0] = labels[0].slice(0, -7);
    if (!labels[0]) invalid();
    return {
      verifiedDatabaseUrl: url.href,
      canonicalEndpointHost: labels.join("."),
      databaseName: db,
      effectivePort: "5432",
    };
  } catch {
    return invalid();
  }
}

export function targetFor(url: string, targetId: string): DatabaseTarget {
  const target = parseDatabaseUrl(url);
  const parts = targetId.split("/");
  if (
    parts.length !== 4 ||
    !parts[0] ||
    !parts[1] ||
    parts[2] !== target.databaseName ||
    parts[3] !== target.canonicalEndpointHost
  )
    throw Error("Analytics target mismatch");
  return target;
}

export async function assertAnalyticsDbTarget(
  url: string,
  targetId: string,
): Promise<
  DatabaseTarget & {
    objectId: string | null;
    activeGeneration: string | null;
    generationStartDay: string | null;
  }
> {
  const target = targetFor(url, targetId);
  const client = neon(target.verifiedDatabaseUrl, {
    // Workers supports manual redirects. Neon rejects the 3xx without forwarding credentials.
    fetchOptions: { signal: AbortSignal.timeout(5000), redirect: "manual" },
  });
  const [row] = await client.query(
    "SELECT current_database() AS db, (SELECT value FROM meta WHERE key='db_target_id') AS marker, (SELECT value FROM meta WHERE key='analytics_do_object_id_hex') AS pin, (SELECT value FROM meta WHERE key='analytics_do_generation_id') AS generation, (SELECT value FROM meta WHERE key='analytics_generation_start_day') AS start_day",
  );
  if (
    row.db !== target.databaseName ||
    row.marker !== targetId ||
    (row.pin !== null && typeof row.pin !== "string")
  )
    throw Error("Analytics target mismatch");
  return {
    ...target,
    objectId: row.pin as string | null,
    activeGeneration: typeof row.generation === "string" ? row.generation : null,
    generationStartDay: typeof row.start_day === "string" ? row.start_day : null,
  };
}
