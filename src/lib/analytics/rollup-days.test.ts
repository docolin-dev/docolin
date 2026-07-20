import { describe, expect, test } from "bun:test";
import { completedUtcDay, lagDays, rollupDays } from "./rollup-days";

describe("rollup day planning", () => {
  const now = new Date("2026-07-10T12:00:00Z");

  test("never includes the current UTC day", () => {
    expect(completedUtcDay(now)).toBe("2026-07-09");
    expect(rollupDays(now, null)).toEqual(["2026-07-08", "2026-07-09"]);
  });

  test("fills an outage oldest-first while still re-reading the last two days", () => {
    expect(rollupDays(now, "2026-07-01", 3)).toEqual([
      "2026-07-02",
      "2026-07-03",
      "2026-07-04",
      "2026-07-08",
      "2026-07-09",
    ]);
  });

  test("does not duplicate late days already in the gap", () => {
    expect(rollupDays(now, "2026-07-07", 5)).toEqual(["2026-07-08", "2026-07-09"]);
  });

  test("measures completed-day lag", () => {
    expect(lagDays(now, "2026-07-01")).toBe(8);
    expect(lagDays(now, "2026-07-09")).toBe(0);
  });
});
