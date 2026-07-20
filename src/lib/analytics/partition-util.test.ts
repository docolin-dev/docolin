import { describe, expect, test } from "bun:test";
import { isoDay, monthStart, monthSuffix, retentionCutoff, upperBoundOf } from "./partition-util";

const utc = (iso: string): Date => new Date(iso);

describe("monthStart", () => {
  test("returns the first of the month, in UTC", () => {
    expect(isoDay(monthStart(utc("2026-07-10T13:00:00Z"), 0))).toBe("2026-07-01");
  });

  test("walks forward and backward across year boundaries", () => {
    expect(isoDay(monthStart(utc("2026-11-15T00:00:00Z"), 2))).toBe("2027-01-01");
    expect(isoDay(monthStart(utc("2026-02-15T00:00:00Z"), -3))).toBe("2025-11-01");
  });
});

describe("monthSuffix", () => {
  test("zero-pads the month", () => {
    expect(monthSuffix(utc("2026-07-01T00:00:00Z"))).toBe("202607");
    expect(monthSuffix(utc("2026-12-01T00:00:00Z"))).toBe("202612");
  });
});

describe("retentionCutoff", () => {
  test("is the start of the month `retainMonths` before now", () => {
    expect(retentionCutoff(utc("2026-07-10T00:00:00Z"), 6)).toBe("2026-01-01");
    expect(retentionCutoff(utc("2026-07-10T00:00:00Z"), 0)).toBe("2026-07-01");
  });

  test("refuses a negative or fractional retention, which would select live partitions", () => {
    expect(() => retentionCutoff(utc("2026-07-10T00:00:00Z"), -1)).toThrow();
    expect(() => retentionCutoff(utc("2026-07-10T00:00:00Z"), 1.5)).toThrow();
    expect(() => retentionCutoff(utc("2026-07-10T00:00:00Z"), Number.NaN)).toThrow();
  });
});

describe("upperBoundOf", () => {
  test("extracts the exclusive upper day from a range bound", () => {
    expect(upperBoundOf("FOR VALUES FROM ('2026-07-01') TO ('2026-08-01')")).toBe("2026-08-01");
  });

  test("returns null for the DEFAULT partition and anything unparseable", () => {
    // Verified against Postgres: a DEFAULT partition's bound expression is the literal
    // "DEFAULT", so it has no upper day and must never be selected for a drop.
    expect(upperBoundOf("DEFAULT")).toBeNull();
    expect(upperBoundOf(null)).toBeNull();
    expect(upperBoundOf("FOR VALUES FROM ('2026-07-01')")).toBeNull();
  });

  test("a dropped partition compares correctly against a cutoff", () => {
    // The July partition ends 2026-08-01; with a cutoff of 2026-08-01 it is exactly aged out.
    const upper = upperBoundOf("FOR VALUES FROM ('2026-07-01') TO ('2026-08-01')");
    if (upper === null) throw new Error("expected a bound");
    expect(upper <= "2026-08-01").toBe(true);
    expect(upper <= "2026-07-31").toBe(false);
  });
});
