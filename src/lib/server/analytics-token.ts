import { createHmac, timingSafeEqual } from "node:crypto";
import { isUuid } from "../doco-urls";

export interface Keys {
  [name: string]: string | undefined;
  ANALYTICS_TOKEN_SECRET?: string;
  ANALYTICS_TOKEN_SECRET_PREVIOUS?: string;
}
type Domain = "analytics" | "search";
function tag(domain: Domain, payload: string, key: string): Buffer {
  return createHmac("sha256", key)
    .update("docolin-" + domain + "-token:v1:" + payload)
    .digest()
    .subarray(0, 16);
}
let warned = false;
function sign(domain: Domain, ids: string[], { ANALYTICS_TOKEN_SECRET: key }: Keys): string | null {
  if (!key || !ids.every(isUuid)) {
    if (!warned) {
      console.warn("analytics_signing_unavailable");
      warned = true;
    }
    return null;
  }
  const payload = ids
    .map((id) => Buffer.from(id.replaceAll("-", ""), "hex").toString("base64url"))
    .join(".");
  return payload + "." + tag(domain, payload, key).toString("base64url");
}
export const signAnalyticsToken = (
  docoId: string,
  versionId: string,
  projectId: string,
  keys: Keys,
): string | null => sign("analytics", [docoId, versionId, projectId], keys);
export const signSearchToken = (docoId: string, projectId: string, keys: Keys): string | null =>
  sign("search", [docoId, projectId], keys);

export function verifyToken(
  domain: Domain,
  token: string,
  keys: Keys,
): { docoId: string; projectId: string; versionId: string | null } | null {
  if (!keys.ANALYTICS_TOKEN_SECRET || token.length !== (domain === "analytics" ? 91 : 68))
    return null;
  const parts = token.split(".");
  if (parts.length !== (domain === "analytics" ? 4 : 3) || parts.some((p) => p.length !== 22))
    return null;
  // The decoder accepts padding and alternate spellings. Require the canonical
  // encoding of exactly 16 bytes for every UUID and the authentication tag.
  const decoded = parts.map((part) => Buffer.from(part, "base64url"));
  if (decoded.some((bytes, i) => bytes.length !== 16 || bytes.toString("base64url") !== parts[i]))
    return null;
  const mac = decoded[decoded.length - 1];
  const payload = parts.slice(0, -1).join(".");
  if (
    ![keys.ANALYTICS_TOKEN_SECRET, keys.ANALYTICS_TOKEN_SECRET_PREVIOUS].some(
      (k) => k && timingSafeEqual(mac, tag(domain, payload, k)),
    )
  )
    return null;
  const ids = decoded.slice(0, -1).map((bytes) => {
    const hex = bytes.toString("hex");
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join("-");
  });
  return {
    docoId: ids[0],
    projectId: ids[ids.length - 1],
    versionId: domain === "analytics" ? ids[1] : null,
  };
}
