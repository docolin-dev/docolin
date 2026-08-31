import { describe, expect, test } from "bun:test";
import {
  HLL_LOG2M,
  HLL_MAX_RANK,
  HLL_REGISTER_COUNT,
  HLL_TYPMOD,
  hash64FromDigest,
  hllRegisterOf,
  isValidHllRegister,
  syntheticHashval,
} from "./hll";

// The vectors below were taken from `hll 2.19` running on a Neon development database
// (Postgres 18), not from its documentation. They pin the two facts the whole uniques
// design rests on. If any of them fail, every stored sketch is wrong, silently.
describe("postgresql-hll compatibility vectors", () => {
  test("the register index is the low log2m bits", () => {
    // Measured: flipping bit 0 or bit 11 lands in a different register; flipping bit 12
    // or bit 40 lands in the same one.
    const base = 305419896n;
    expect(hllRegisterOf(base).index).not.toBe(hllRegisterOf(base ^ 1n).index);
    expect(hllRegisterOf(base).index).not.toBe(hllRegisterOf(base ^ 2048n).index);
    expect(hllRegisterOf(base).index).toBe(hllRegisterOf(base ^ 4096n).index);
    expect(hllRegisterOf(base).index).toBe(hllRegisterOf(base ^ (1n << 40n)).index);
  });

  test("the rank counts trailing zeros, not leading zeros", () => {
    // Measured: hll_add(empty, 20480) and hll_add(empty, 4096) produce the identical
    // sketch \x138c40000080. That holds only if rank = trailingZeros(remaining) + 1.
    // Under a leading-zero reading, 20480 would collide with 1 << 61 instead, and the
    // extension produced a different sketch (\x138c40000f80) for that.
    expect(hllRegisterOf(20480n)).toEqual({ index: 0, rank: 1 });
    expect(hllRegisterOf(4096n)).toEqual({ index: 0, rank: 1 });
    expect(hllRegisterOf(20480n)).toEqual(hllRegisterOf(4096n));
    expect(hllRegisterOf(1n << 61n)).not.toEqual(hllRegisterOf(20480n));
  });

  test("ranks saturate at HLL_MAX_RANK rather than overflowing", () => {
    // Measured: 1 << 61 stores register value 31 (\x138c40000f80), i.e. rank 50 clamped.
    expect(hllRegisterOf(1n << 61n)).toEqual({ index: 0, rank: HLL_MAX_RANK });
    // A zero remainder is the extreme case: rank RANK_BITS + 1, also clamped.
    expect(hllRegisterOf(0n).rank).toBe(HLL_MAX_RANK);
  });

  test("the typmod string matches the pinned parameters", () => {
    // Guards against expthresh silently drifting back to the default, which would make
    // `hll` store raw visitor hashes in EXPLICIT mode. No test of the *numbers* catches this.
    expect(HLL_TYPMOD).toBe("hll(12,5,0,1)");
  });
});

describe("hllRegisterOf", () => {
  test("extracts the register index from the low bits", () => {
    expect(hllRegisterOf(0n).index).toBe(0);
    expect(hllRegisterOf(4095n).index).toBe(4095);
    expect(hllRegisterOf(4096n).index).toBe(0);
    expect(hllRegisterOf(4097n).index).toBe(1);
  });

  test("ranks are always within the representable range", () => {
    for (let i = 0; i < 512; i += 1) {
      const hash = (BigInt(i) * 0x9e3779b97f4a7c15n) & ((1n << 64n) - 1n);
      const { index, rank } = hllRegisterOf(hash);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(HLL_REGISTER_COUNT);
      expect(rank).toBeGreaterThanOrEqual(1);
      expect(rank).toBeLessThanOrEqual(HLL_MAX_RANK);
    }
  });

  test("ignores bits above 64", () => {
    expect(hllRegisterOf((1n << 64n) | 4097n)).toEqual(hllRegisterOf(4097n));
  });

  test("rank increases with each trailing zero", () => {
    expect(hllRegisterOf(1n << 12n).rank).toBe(1);
    expect(hllRegisterOf(1n << 13n).rank).toBe(2);
    expect(hllRegisterOf(1n << 14n).rank).toBe(3);
  });
});

describe("syntheticHashval", () => {
  test("round-trips for EVERY (index, rank) the design can produce", () => {
    // Exhaustive on purpose: this is the property the whole uniques pipeline rests on, and
    // the full 4096 x 31 space is only ~127k cheap iterations. A sampled loop could miss an
    // index/rank bit overlap introduced by a future edit.
    let checked = 0;
    for (let index = 0; index < HLL_REGISTER_COUNT; index += 1) {
      for (let rank = 1; rank <= HLL_MAX_RANK; rank += 1) {
        expect(hllRegisterOf(syntheticHashval({ index, rank }))).toEqual({ index, rank });
        checked += 1;
      }
    }
    expect(checked).toBe(HLL_REGISTER_COUNT * HLL_MAX_RANK);
  });

  test("reproduces the register of any real hash", () => {
    for (let i = 0; i < 512; i += 1) {
      const hash = (BigInt(i) * 0xff51afd7ed558ccdn) & ((1n << 64n) - 1n);
      const register = hllRegisterOf(hash);
      expect(hllRegisterOf(syntheticHashval(register))).toEqual(register);
    }
  });

  test("matches the value postgres derived for rank 1, register 0", () => {
    expect(syntheticHashval({ index: 0, rank: 1 })).toBe(4096n);
  });

  test("stays positive and inside a signed 64-bit bigint", () => {
    const largest = syntheticHashval({ index: HLL_REGISTER_COUNT - 1, rank: HLL_MAX_RANK });
    expect(largest).toBeGreaterThan(0n);
    expect(largest).toBeLessThan(1n << 63n);
    // Concretely: 2^(12 + 31 - 1) + 4095, well under Postgres's bigint ceiling.
    expect(largest).toBe((1n << BigInt(HLL_LOG2M + HLL_MAX_RANK - 1)) | 4095n);
  });

  test("rejects out-of-range registers", () => {
    expect(() => syntheticHashval({ index: -1, rank: 1 })).toThrow();
    expect(() => syntheticHashval({ index: HLL_REGISTER_COUNT, rank: 1 })).toThrow();
    expect(() => syntheticHashval({ index: 0, rank: 0 })).toThrow();
    expect(() => syntheticHashval({ index: 0, rank: HLL_MAX_RANK + 1 })).toThrow();
  });

  test("rejects a rank that is not whole, which is the realistic bad value", () => {
    // The rank reaches storage from Analytics Engine's MAX(double1), a float column, so a
    // fractional one is what a malformed row actually looks like. It is the only guard before
    // syntheticHashval, and a BigInt of a fraction throws a RangeError that takes the whole day's
    // rollup transaction down with it. Every other case here is an integer, so the index half of
    // the same check was pinned and the rank half was not.
    expect(isValidHllRegister(0, 1.5)).toBe(false);
    expect(isValidHllRegister(0, Number.NaN)).toBe(false);
    expect(isValidHllRegister(1.5, 1)).toBe(false);
    expect(() => syntheticHashval({ index: 0, rank: 1.5 })).toThrow();
  });
});

describe("hash64FromDigest", () => {
  test("reads the leading eight bytes big-endian", () => {
    const digest = new Uint8Array([0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xff]);
    expect(hash64FromDigest(digest)).toBe(0x0123456789abcdefn);
  });

  test("handles an all-ones digest without sign trouble", () => {
    expect(hash64FromDigest(new Uint8Array(8).fill(0xff))).toBe((1n << 64n) - 1n);
  });

  test("rejects a short digest, by the guard rather than by accident", () => {
    // Without the length check the loop reads past the end, gets undefined, and BigInt(undefined)
    // throws a TypeError, so a bare `toThrow()` is satisfied whether the guard exists or not.
    // Matching the message is what makes this test about the boundary.
    expect(() => hash64FromDigest(new Uint8Array(7))).toThrow("digest too short");
    expect(() => hash64FromDigest(new Uint8Array(0))).toThrow("digest too short");
    expect(hash64FromDigest(new Uint8Array(8))).toBe(0n);
  });
});
