// Permanent v1 layout. Keep PostgreSQL EXPLICIT representation disabled.
export const REGISTER_COUNT = 2048;
const MAX_SPARSE = 512;
export interface Register {
  index: number;
  rank: number;
}

export function hllRegisterOf(hash: bigint): Register {
  const value = BigInt.asUintN(64, hash);
  let rem = value >> 11n;
  let rank = rem === 0n ? 0 : 1;
  while (rank > 0 && rank < 31 && (rem & 1n) === 0n) {
    rem >>= 1n;
    rank++;
  }
  return { index: Number(value & 2047n), rank };
}

export async function observe(
  key: CryptoKey,
  scope: string,
  year: number,
  subjectId: string,
  addressKey: string,
): Promise<Register> {
  const message = ["v1", scope, String(year), subjectId, addressKey].join("|");
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return hllRegisterOf(new DataView(digest).getBigUint64(0, false));
}

export function validateSketch(blob: Uint8Array, keyId: string): void {
  if (!keyId) throw Error("Missing annual key");
  if (blob[0] === 2 && blob.length === REGISTER_COUNT + 1) {
    for (let i = 1; i < blob.length; i++) if (blob[i] > 31) throw Error("Invalid dense rank");
    return;
  }
  if (blob[0] !== 1 || (blob.length - 1) % 3 !== 0 || blob.length > 1 + 3 * MAX_SPARSE)
    throw Error("Invalid sketch encoding");
  let previous = -1;
  for (let p = 1; p < blob.length; p += 3) {
    const index = blob[p] * 256 + blob[p + 1];
    if (index <= previous || index >= REGISTER_COUNT || blob[p + 2] < 1 || blob[p + 2] > 31)
      throw Error("Invalid sparse register");
    previous = index;
  }
}

// Null means the observed rank did not change and no write should be charged.
export function foldSketch(
  blob: Uint8Array,
  keyId: string,
  { index, rank }: Register,
): Uint8Array | null {
  validateSketch(blob, keyId);
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= REGISTER_COUNT ||
    !Number.isInteger(rank) ||
    rank < 0 ||
    rank > 31
  )
    throw Error("Invalid register");
  if (!rank) return null;
  if (blob[0] === 2) {
    if (blob[1 + index] >= rank) return null;
    const next = new Uint8Array(blob);
    next[index + 1] = rank;
    return next;
  }
  let pos = 1;
  for (; pos < blob.length; pos += 3) {
    const i = blob[pos] * 256 + blob[pos + 1];
    if (i === index) {
      if (blob[pos + 2] >= rank) return null;
      const next = new Uint8Array(blob);
      next[pos + 2] = rank;
      return next;
    }
    if (i > index) break;
  }
  if (blob.length === 1 + 3 * MAX_SPARSE) {
    const dense = new Uint8Array(REGISTER_COUNT + 1);
    dense[0] = 2;
    for (let i = 1; i < blob.length; i += 3) dense[1 + blob[i] * 256 + blob[i + 1]] = blob[i + 2];
    dense[index + 1] = rank;
    return dense;
  }
  const next = new Uint8Array(blob.length + 3);
  next.set(blob.subarray(0, pos));
  next.set([index >>> 8, index & 255, rank], pos);
  next.set(blob.subarray(pos), pos + 3);
  return next;
}
