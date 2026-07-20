// Derives a unique-reader observation from a request, and then throws the derivation away.
//
// docolin does NOT store a visitor hash. It converts the hash into a single HyperLogLog
// (register, rank) pair and stores only that: seventeen bits, shared by every reader who
// lands in the same register out of 4096. The hash exists for microseconds inside one edge
// invocation and is never written anywhere. That, not salt rotation, is the guarantee.
//
// Three properties are load-bearing, and each is a deliberate choice rather than an accident:
//
//   1. FULL address, not a /24 network. The coarse prefix docolin uses for stamp clustering
//      is wrong here: CGNAT and campus NAT collapse thousands of readers into one bucket, so
//      mobile readership would undercount by an order of magnitude, and the prefix is
//      protocol-biased (an IPv4 /24 can hide thousands of people, an IPv6 /48 is usually one
//      household). Since the hash is never stored, full resolution costs nothing.
//
//   2. DOCO-SCOPED. The doco id is part of the HMAC message, so the same reader produces
//      unrelated registers on two different docos. Even someone holding the secret and the
//      whole database cannot correlate a reader across docos, because the correlation was
//      never computable.
//
//   3. YEAR EPOCH, in the message. A union deduplicates a reader only if that reader hashes
//      to the same register in both sketches, so the epoch is the largest window over which a
//      unique count is true. See ./epoch.ts for why a shorter epoch is worse for privacy here,
//      not better.
//
// Pure apart from WebCrypto, and takes the secret as an argument, so both the edge worker
// (which has no SvelteKit aliases) and the app can call it.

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
 * The HLL register a reader falls into for one doco in one epoch, or null when the address
 * is unusable or the secret is not configured. It refuses to degrade to an unkeyed hash: without
 * the secret it records nothing at all.
 */
export async function docoVisitorRegister(
  secret: string | undefined,
  input: VisitorInput,
): Promise<HllRegister | null> {
  if (secret === undefined || secret.length === 0) return null;
  if (input.address.length === 0) return null;
  const docoId = input.docoId ?? "";
  if (docoId.length === 0) return null;

  const message = joinFields([
    MESSAGE_VERSION,
    "doco",
    input.epoch,
    input.address,
    input.uaClass,
    docoId,
  ]);
  if (message === null) return null;
  return hllRegisterOf(hash64FromDigest(await hmacSha256(secret, message)));
}

/**
 * The per-version counterpart. Both the doco and version are inside a separately tagged HMAC
 * message, so even observations for two versions of the same doco cannot be correlated. These
 * sketches are compared independently and are never unioned into the doco-wide unique count.
 */
export async function docoVersionVisitorRegister(
  secret: string | undefined,
  input: VisitorInput,
): Promise<HllRegister | null> {
  if (secret === undefined || secret.length === 0) return null;
  if (input.address.length === 0) return null;
  const docoId = input.docoId ?? "";
  const versionId = input.versionId ?? "";
  if (docoId.length === 0 || versionId.length === 0) return null;

  const message = joinFields([
    MESSAGE_VERSION,
    "doco-version",
    input.epoch,
    input.address,
    input.uaClass,
    docoId,
    versionId,
  ]);
  if (message === null) return null;
  return hllRegisterOf(hash64FromDigest(await hmacSha256(secret, message)));
}

/**
 * The project-wide counterpart. Its own HMAC domain (tagged "project" and keyed by the project
 * id), so a reader's project register is unrelated to their doco or site registers. That domain
 * separation is why project uniques must be their own sketch, not a union of the docos' sketches:
 * the same reader on two docos of one project produces unrelated doco registers, so unioning
 * them would count that reader more than once.
 */
export async function projectVisitorRegister(
  secret: string | undefined,
  input: VisitorInput,
): Promise<HllRegister | null> {
  if (secret === undefined || secret.length === 0) return null;
  if (input.address.length === 0) return null;
  const projectId = input.projectId ?? "";
  if (projectId.length === 0) return null;

  const message = joinFields([
    MESSAGE_VERSION,
    "project",
    input.epoch,
    input.address,
    input.uaClass,
    projectId,
  ]);
  if (message === null) return null;
  return hllRegisterOf(hash64FromDigest(await hmacSha256(secret, message)));
}

/**
 * The site-wide counterpart. Scoped to the site rather than a doco, and written as a
 * datapoint that carries no doco id at all, so no stored row reveals what a given reader read.
 */
export async function siteVisitorRegister(
  secret: string | undefined,
  input: VisitorInput,
): Promise<HllRegister | null> {
  if (secret === undefined || secret.length === 0) return null;
  if (input.address.length === 0) return null;

  const message = joinFields([MESSAGE_VERSION, "site", input.epoch, input.address, input.uaClass]);
  if (message === null) return null;
  return hllRegisterOf(hash64FromDigest(await hmacSha256(secret, message)));
}
