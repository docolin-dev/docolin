import { describe, expect, test } from "bun:test";
import { isUuid } from "./uuid";

const REAL = "11111111-1111-4111-8111-111111111111";

describe("isUuid", () => {
  test("accepts a uuid in either case", () => {
    expect(isUuid(REAL)).toBe(true);
    expect(isUuid("AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE")).toBe(true);
  });

  test("refuses a well-shaped id holding a character no uuid column accepts", () => {
    // The whole reason this checks the character set rather than the shape. These are 36 long
    // with hyphens in the right places, so a length-and-shape check passes them, and Postgres
    // then throws on the cast mid-statement. That aborts the day's rollup, and the cursor stays
    // behind it, so the same day fails identically on every retry until it ages out of WAE.
    for (const value of [
      "gggggggg-1111-4111-8111-111111111111",
      "1111111z-1111-4111-8111-111111111111",
      "11111111-1111-4111-8111-11111111111g",
      "11111111-1111-4111-8111-1111111111 1",
    ]) {
      expect(isUuid(value)).toBe(false);
    }
  });

  test("refuses a hyphen in the wrong place, even with the right length", () => {
    expect(isUuid("111111111-111-4111-8111-111111111111")).toBe(false);
    expect(isUuid("11111111_1111-4111-8111-111111111111")).toBe(false);
  });

  test("refuses the wrong length", () => {
    expect(isUuid(`${REAL}1`)).toBe(false);
    expect(isUuid(REAL.slice(0, 35))).toBe(false);
    expect(isUuid("")).toBe(false);
  });

  test("refuses a value that is not a string", () => {
    // It narrows `unknown`, and the values come from a parsed request body.
    for (const value of [null, undefined, 42, {}, [], { toString: () => REAL }]) {
      expect(isUuid(value)).toBe(false);
    }
  });
});
