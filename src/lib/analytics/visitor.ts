// Derives a unique-reader observation from a request, and then throws the derivation away.
//
// docolin does NOT store a visitor hash. It converts the hash into a single HyperLogLog
// (register, rank) pair and stores only that: seventeen bits, shared by every reader who
// lands in the same register out of 4096. The hash exists for microseconds inside one edge
// invocation and is never written anywhere. That, not salt rotation, is the guarantee.
//
// Three properties are load-bearing, and each is a deliberate choice rather than an accident:
//
//   1. ONE HOUSEHOLD OR DEVICE, per protocol. A single prefix rule would be wrong, because the
//      protocols are not comparable: an IPv4 /24 can hide thousands of people behind CGNAT or
//      campus NAT, while an IPv6 /64 is one LAN, and one device on mobile. So IPv4 is taken
//      whole and IPv6 is cut to its /64, which puts both on the same footing.
//
//      Taking IPv6 whole instead would count the same reader again every time their address
//      changed, and every major OS rotates the interface identifier daily by default. One
//      laptop reading on five days would be five readers, while an IPv4 reader on a stable
//      address stayed one, so the figure would drift toward reader-days for IPv6 traffic alone
//      and the drift would grow with IPv6 adoption. A shared /64 does undercount, but an IPv4
//      household behind NAT already does, so this is the same imprecision applied evenly.
//
//   2. DOCO-SCOPED. The doco id is part of the HMAC message, so the same reader produces
//      unrelated registers on two different docos. Nothing in the durable store relates them, so
//      a reader seen on one doco cannot be looked up on another there. Two things it does NOT
//      prevent. Confirming a candidate: someone holding the secret and a specific address can
//      re-derive that address's register per doco and test it against the sketches, which is
//      weak evidence, since a register is shared by everyone who falls into it, and it closes
//      when the epoch's key is deleted. And Analytics Engine: a reader's four registers are
//      written in one invocation, milliseconds apart, into rows that keep timestamps, so a
//      holder of the WAE token can match them by time until they age out of its window. That is
//      the same upstream exposure `events.ts` records for `page_request` and `page_geo`.
//
//   3. YEAR EPOCH, in the message. A union deduplicates a reader only if that reader hashes
//      to the same register in both sketches, so the epoch is the largest window over which a
//      unique count is true. See ./epoch.ts for why a shorter epoch is worse for privacy here,
//      not better.
//
// Takes the secret as an argument rather than reading env, so both the edge worker and the app
// can call it.

import { hash64FromDigest, hllRegisterOf, type HllRegister } from "./hll";
import { FIELD_SEPARATOR as SEPARATOR } from "./key-separator";

/**
 * Message version. Bumping this re-partitions every register, so it is exactly as permanent
 * as the HLL parameters and belongs in the same conversation.
 */
const MESSAGE_VERSION = "v1";

export interface VisitorInput {
  /** The epoch this observation belongs to, from `analyticsEpoch`. */
  readonly epoch: string;
  /** The client address, exactly as the edge saw it. Never stored, never logged. */
  readonly address: string;
  /** Coarse UA class, so two different clients behind one address count separately. */
  readonly uaClass: string;
  /** The doco, for a doco-scoped observation. Omitted for the site-scoped one. */
  readonly docoId?: string;
  /** The exact version, only for an independently scoped per-version observation. */
  readonly versionId?: string;
  /** The project, for a project-scoped observation. Its own HMAC domain, like the site one. */
  readonly projectId?: string;
}

const IPV6_GROUPS = 8;
const IPV6_PREFIX_GROUPS = 4;

/**
 * One group in its canonical spelling, so two ways of writing one address cannot become two
 * readers. `2001:0DB8` and `2001:db8` are the same network and must key the same.
 */
function canonicalGroup(group: string): string {
  const value = Number.parseInt(group, 16);
  return Number.isNaN(value) ? group.toLowerCase() : value.toString(16);
}

/**
 * The part of a client address that identifies a household or a device, per protocol.
 *
 * IPv4 is returned whole. IPv6 is cut to its first four groups, its /64. Anything carrying a dot
 * is treated as IPv4, which covers the dotted IPv4-mapped forms (`::ffff:203.0.113.7`), because
 * cutting those to a /64 would collapse every mapped address onto one register.
 */
export function addressKey(address: string): string {
  if (!address.includes(":") || address.includes(".")) return address;
  const prefix = (groups: readonly string[]): string =>
    groups.slice(0, IPV6_PREFIX_GROUPS).map(canonicalGroup).join(":");
  if (!address.includes("::")) return prefix(address.split(":"));

  const [head, tail] = address.split("::", 2);
  const headGroups = head.length > 0 ? head.split(":") : [];
  const tailGroups = tail.length > 0 ? tail.split(":") : [];
  // `::` stands for however many all-zero groups are missing, so the groups after it only land in
  // the prefix once the padding is counted: `2a00:1450::1:2:3:4` is 2a00:1450:0:0, not 2a00:1450:1:2.
  const missing = IPV6_GROUPS - headGroups.length - tailGroups.length;
  if (missing < 0) return prefix(headGroups);
  const zeros = Array.from({ length: missing }, () => "0");
  return prefix([...headGroups, ...zeros, ...tailGroups]);
}

/**
 * Joins the message fields with the separator, refusing (null) if any field contains the
 * separator byte. In practice no field can: an address is an IP, a UA class is one of a fixed
 * set, a doco id is a uuid, an epoch is a year. The guard is defense in depth so a future
 * caller passing something exotic collides loudly (a dropped observation) rather than silently
 * merging two readers into one register.
 */
function joinFields(fields: string[]): string | null {
  for (const field of fields) {
    if (field.includes(SEPARATOR)) return null;
  }
  return fields.join(SEPARATOR);
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

/**
 * The HMAC domain a register belongs to, and the literal tag that goes into the message.
 *
 * Deliberately not `UniqueScope` from ./events, which spells the version scope `doco_version`.
 * These strings are hashed, so the two must never be "tidied" into one: changing a tag by a
 * single character repartitions every register under it, which silently orphans the sketches
 * already stored and cannot be migrated, only abandoned at the next salt epoch.
 */
export type VisitorScope = "site" | "doco" | "doco-version" | "project";

/**
 * The ids that follow the common prefix for a scope, or null when a required one is missing.
 *
 * The scope decides both what identifies the reader and what the message must carry, so the two
 * cannot fall out of step: a scope added here without its fields does not compile.
 */
function scopeFields(scope: VisitorScope, input: VisitorInput): string[] | null {
  const docoId = input.docoId ?? "";
  const versionId = input.versionId ?? "";
  const projectId = input.projectId ?? "";
  switch (scope) {
    case "site":
      return [];
    case "doco":
      return docoId.length > 0 ? [docoId] : null;
    case "doco-version":
      return docoId.length > 0 && versionId.length > 0 ? [docoId, versionId] : null;
    case "project":
      return projectId.length > 0 ? [projectId] : null;
  }
}

/**
 * The HLL register a reader falls into for one scope in one epoch, or null when the address is
 * unusable, a required id is missing, or the secret is not configured. It refuses to degrade to
 * an unkeyed hash: without the secret it records nothing at all.
 */
export async function visitorRegister(
  secret: string | undefined,
  scope: VisitorScope,
  input: VisitorInput,
): Promise<HllRegister | null> {
  if (secret === undefined || secret.length === 0) return null;
  if (input.address.length === 0) return null;
  const fields = scopeFields(scope, input);
  if (fields === null) return null;

  const message = joinFields([
    MESSAGE_VERSION,
    scope,
    input.epoch,
    addressKey(input.address),
    input.uaClass,
    ...fields,
  ]);
  if (message === null) return null;
  return hllRegisterOf(hash64FromDigest(await hmacSha256(secret, message)));
}
