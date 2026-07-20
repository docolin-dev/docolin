// HyperLogLog register math, shared by the edge worker (which derives registers) and
// the rollup (which rebuilds sketches). Pure: no env, no crypto, no $lib imports, so the
// edge worker can import it directly without SvelteKit's aliases.
//
// The rollup takes max(rank) per register, which reconstructs the sketch exactly, because that
// is precisely how HLL folds a stream. What a register is, and why it is not a visitor
// identifier, is in visitor.ts where it is derived.
//
// PARAMETERS ARE PERMANENT. postgresql-hll cannot fold a wider sketch into a narrower one
// (hll_union raises "register count does not match: source uses 4096 and dest uses 2048"),
// so a change orphans every stored sketch. The only escape is the sketch_version column.

/** Number of register-index bits. 4096 registers, ~1.6% standard error. Permanent. */
export const HLL_LOG2M = 12;

/**
 * Bits per register, so ranks saturate at 31. Permanent.
 * Saturation is real but unreachable: it needs ~4e12 distinct readers on one doco.
 */
export const HLL_REGWIDTH = 5;

/**
 * EXPLICIT representation disabled. NOT a tuning knob, a privacy requirement: below its
 * promotion threshold `hll` stores the raw 64-bit hash values verbatim (measured: a
 * 150-element sketch is 1207 bytes = 150 * 8 + 7). For docolin's long tail that would make
 * the stored "sketch" a plain list of visitor hashes. Disabling it also *improves* accuracy
 * at low cardinality and shrinks the rows.
 */
export const HLL_EXPTHRESH = 0;

/** Sparse representation on: the long tail stays tiny and near-exact. */
export const HLL_SPARSEON = 1;

/** The Postgres type modifier these constants imply: `hll(12,5,0,1)`. */
export const HLL_TYPMOD = `hll(${String(HLL_LOG2M)},${String(HLL_REGWIDTH)},${String(HLL_EXPTHRESH)},${String(HLL_SPARSEON)})`;

/** The same four parameters as the argument list `hll_add_agg` takes. */
export const HLL_AGG_PARAMS = `${String(HLL_LOG2M)}, ${String(HLL_REGWIDTH)}, ${String(HLL_EXPTHRESH)}, ${String(HLL_SPARSEON)}`;

/**
 * Which sketch layout a stored row uses. Rows of different versions are never unioned, so this
 * is the one escape hatch if the parameters above ever have to change: write a new version
 * alongside the old rather than reinterpreting them.
 */
export const SKETCH_VERSION = 1;

export const HLL_REGISTER_COUNT = 1 << HLL_LOG2M;

/** 31. Ranks above this saturate, exactly as postgresql-hll does internally. */
export const HLL_MAX_RANK = (1 << HLL_REGWIDTH) - 1;

/** Bits left over for the rank once the register index is taken: 52. */
const RANK_BITS = 64 - HLL_LOG2M;

const INDEX_MASK = (1n << BigInt(HLL_LOG2M)) - 1n;
const RANK_MASK = (1n << BigInt(RANK_BITS)) - 1n;
const U64_MASK = (1n << 64n) - 1n;

/** One HLL register observation: which register, and the rank observed in it. */
export interface HllRegister {
  /** Register index, 0 .. HLL_REGISTER_COUNT - 1. */
  readonly index: number;
  /** Rank, 1 .. HLL_MAX_RANK. */
  readonly rank: number;
}

/**
 * Splits a 64-bit hash into the (register, rank) pair postgresql-hll would derive from it.
 *
 * Verified against `hll 2.19` on Postgres 18 rather than inferred from its README:
 *   - the register index is the LOW log2m bits (flipping bit 0 or bit 11 changes the
 *     register; flipping bit 12 or bit 40 does not);
 *   - the rank counts TRAILING zeros of the remaining bits, plus one
 *     (`hll_add(empty, 20480)` and `hll_add(empty, 4096)` produce the identical sketch
 *     `\x138c40000080`, which only holds under the trailing-zero reading);
 *   - ranks above HLL_MAX_RANK saturate rather than error (`1 << 61` yields register
 *     value 31, `\x138c40000f80`).
 */
export function hllRegisterOf(hash64: bigint): HllRegister {
  const hash = hash64 & U64_MASK;
  const index = Number(hash & INDEX_MASK);
  const remaining = (hash >> BigInt(HLL_LOG2M)) & RANK_MASK;

  // An all-zero remainder means "no 1-bit anywhere", i.e. a rank of RANK_BITS + 1.
  // It saturates below, like every other oversized rank.
  let rank: number;
  if (remaining === 0n) {
    rank = RANK_BITS + 1;
  } else {
    let trailing = 0;
    let bits = remaining;
    while ((bits & 1n) === 0n) {
      bits >>= 1n;
      trailing += 1;
    }
    rank = trailing + 1;
  }

  return { index, rank: Math.min(rank, HLL_MAX_RANK) };
}

/**
 * Builds a 64-bit value that postgresql-hll will read back as exactly this (register, rank).
 *
 * This is what lets the rollup rebuild a sketch without ever touching a visitor hash and
 * without hand-encoding postgresql-hll's binary format: feed these synthetic values to
 * `hll_add_agg` and the extension does its own encoding, sparse or dense, correctly. At most
 * HLL_REGISTER_COUNT of them exist per doco-day, and each is a deterministic function of
 * (index, rank), so they carry no information about any reader.
 *
 * The result is always positive and below 2^43, so it survives Postgres's signed `bigint`
 * and the `hll_hashval` cast without sign games.
 */
export function syntheticHashval(register: HllRegister): bigint {
  const { index, rank } = register;
  if (!isValidHllRegister(index, rank)) {
    throw new Error(`hll register out of range: index=${String(index)} rank=${String(rank)}`);
  }
  return BigInt(index) | (1n << BigInt(HLL_LOG2M + rank - 1));
}

/**
 * Whether a register index and rank both fall in the valid HLL range. This is the single
 * boundary a bad value would cross to corrupt a sketch, so every producer and consumer gates on
 * it. HLL_REGISTER_COUNT and HLL_MAX_RANK are the bounds.
 */
export function isValidHllRegister(index: number, rank: number): boolean {
  return (
    Number.isInteger(index) &&
    index >= 0 &&
    index < HLL_REGISTER_COUNT &&
    Number.isInteger(rank) &&
    rank >= 1 &&
    rank <= HLL_MAX_RANK
  );
}

/** Reads the leading 8 bytes of a digest as a big-endian unsigned 64-bit value. */
export function hash64FromDigest(digest: Uint8Array): bigint {
  if (digest.length < 8) {
    throw new Error(`digest too short for a 64-bit hash: ${String(digest.length)} bytes`);
  }
  let value = 0n;
  for (let i = 0; i < 8; i += 1) {
    value = (value << 8n) | BigInt(digest[i]);
  }
  return value;
}
