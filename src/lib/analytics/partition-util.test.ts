import { describe, expect, test } from "bun:test";
import {
  isDroppablePartition,
  isIsoDay,
  isoDay,
  monthStart,
  monthSuffix,
  partitionMonths,
  RETAIN_DAILY_MONTHS,
  retentionCutoff,
  upperBoundOf,
} from "./partition-util";

const utc = (iso: string): Date => new Date(iso);

describe("RETAIN_DAILY_MONTHS", () => {
  test("keeps a full year of days plus the month in hand", () => {
    // This number is the multiplicand in a DROP TABLE over three partitioned tables, and what it
    // drops cannot be rebuilt: Analytics Engine's own window is 89 days. Shrinking it to 12 starts
    // dropping days out of the year the per-year unique figures are still being unioned over.
    expect(RETAIN_DAILY_MONTHS).toBe(13);
    expect(retentionCutoff(utc("2026-07-10T00:00:00Z"), RETAIN_DAILY_MONTHS)).toBe("2025-06-01");
  });
});

describe("isIsoDay", () => {
  test("accepts exactly what isoDay produces", () => {
    expect(isIsoDay(isoDay(utc("2026-07-09T00:00:00Z")))).toBe(true);
    expect(isIsoDay("2026-01-01")).toBe(true);
    expect(isIsoDay("2024-02-29")).toBe(true);
  });

  test("refuses the shapes Postgres would accept and an object key would not", () => {
    // This is the whole reason the function exists. Each of these casts fine to a `date`, so the
    // rows come back correct while the object is written to a key nobody ever fetches, and the
    // operator is told it worked. The trailing space is the one a psql heredoc produces.
    expect(isIsoDay("2026-7-9")).toBe(false);
    expect(isIsoDay("2026-07-09 ")).toBe(false);
    expect(isIsoDay(" 2026-07-09")).toBe(false);
    expect(isIsoDay("20260709")).toBe(false);
  });

  test("refuses an expanded year, which the round trip alone accepts", () => {
    // Ten characters, and both are fixpoints of `isoDay`, so a check built only on the round trip
    // passes them. Neither is a day, and the value goes straight into an R2 object key.
    expect(isIsoDay("+020264-07")).toBe(false);
    expect(isIsoDay("-000001-01")).toBe(false);
    expect(isIsoDay("+275760-09")).toBe(false);
  });

  test("refuses a day that does not exist, and junk", () => {
    // A day out of range throws inside a `::date` cast, and the whole export runs in one handler.
    expect(isIsoDay("2026-02-30")).toBe(false);
    expect(isIsoDay("2026-13-01")).toBe(false);
    expect(isIsoDay("2025-02-29")).toBe(false);
    expect(isIsoDay("")).toBe(false);
    expect(isIsoDay("yesterday")).toBe(false);
  });
});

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
});

describe("choosing a partition to drop", () => {
  const july = "FOR VALUES FROM ('2026-07-01') TO ('2026-08-01')";

  test("never drops the DEFAULT partition, whatever the cutoff", () => {
    // DEFAULT accepts a row of any day, so no cutoff can prove it holds nothing live. The only
    // caller feeds DROP TABLE, and these rows cannot be recovered.
    expect(isDroppablePartition("DEFAULT", "2099-01-01")).toBe(false);
    expect(isDroppablePartition(null, "2099-01-01")).toBe(false);
  });

  test("drops a month only once its whole range is behind the cutoff", () => {
    // The upper bound is exclusive, so a bound equal to the cutoff has no in-range day left.
    expect(isDroppablePartition(july, "2026-08-01")).toBe(true);
    expect(isDroppablePartition(july, "2026-08-02")).toBe(true);
    // One day earlier and 31 July is still inside the window.
    expect(isDroppablePartition(july, "2026-07-31")).toBe(false);
  });
});

describe("partitionMonths", () => {
  const months = (now: string, days: string[]): string[] =>
    partitionMonths(new Date(now), days, 2).map(isoDay);

  test("covers the previous month when the rollup writes into it", () => {
    // The failure this exists to stop: on the 1st, the two completed days the rollup always
    // rewrites are both in the month just ended. Rows with no partition go to DEFAULT, and a
    // month can never be split out of DEFAULT afterwards, so they sit outside retention forever.
    expect(months("2026-11-01T02:00:00Z", ["2026-10-30", "2026-10-31"])).toEqual([
      "2026-10-01",
      "2026-11-01",
      "2026-12-01",
      "2027-01-01",
    ]);
  });

  test("covers an older month when a stale cursor reaches back past one", () => {
    expect(months("2026-11-02T02:00:00Z", ["2026-09-28", "2026-10-31", "2026-11-01"])).toEqual([
      "2026-09-01",
      "2026-10-01",
      "2026-11-01",
      "2026-12-01",
      "2027-01-01",
    ]);
  });

  test("still reserves headroom when no days are being written", () => {
    expect(months("2026-11-10T02:00:00Z", [])).toEqual(["2026-11-01", "2026-12-01", "2027-01-01"]);
  });

  test("names each month once when several days share it", () => {
    expect(months("2026-11-10T02:00:00Z", ["2026-11-01", "2026-11-02", "2026-11-03"])).toEqual([
      "2026-11-01",
      "2026-12-01",
      "2027-01-01",
    ]);
  });
});
