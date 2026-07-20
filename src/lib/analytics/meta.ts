import { isUuid } from "./uuid";

export const DOCO_META_HEADER = "x-doco-meta";

/**
 * Where the client writes analytics. Short and unremarkable on purpose: a path containing
 * "analytics" or "events" is refused by content blockers, which would silently lose the reader
 * side of every figure.
 */
export const BEACON_PATH = "/api/e";
export const BEACON_NAVIGATION_PATH = "/api/e/navigation";

/** Whether a pathname is one of the beacon endpoints. */
export function isBeaconPath(pathname: string): boolean {
  return pathname === BEACON_PATH || pathname === BEACON_NAVIGATION_PATH;
}

export interface DocoMeta {
  docoId: string;
  versionId: string;
  projectId: string;
  kindPath: string;
  locale: string;
}

/** Public identifiers cached beside a doco response for the database-free edge worker. */
export function serializeDocoMeta(meta: DocoMeta): string {
  return [meta.docoId, meta.versionId, meta.projectId, meta.kindPath, meta.locale].join(";");
}

/**
 * Parses a meta string, or null when it is not one docolin wrote.
 *
 * The ids get a structural check because the navigation beacon carries this in its request body,
 * where any caller controls it, and the rollup turns a non-empty id straight into a subject with
 * no bucket for the k floor to withhold. It keeps prose out of the open data; it does not prove
 * the subject exists, which only the rollup could do.
 */
export function parseDocoMeta(value: string | null): DocoMeta | null {
  if (value === null) return null;
  const fields = value.split(";");
  if (fields.length !== 5 || fields.some((field) => field.length === 0)) return null;
  if (!isUuid(fields[0]) || !isUuid(fields[1]) || !isUuid(fields[2])) return null;
  return {
    docoId: fields[0],
    versionId: fields[1],
    projectId: fields[2],
    kindPath: fields[3],
    locale: fields[4],
  };
}
