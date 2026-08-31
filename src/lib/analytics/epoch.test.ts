import { describe, expect, test } from "bun:test";
import {
  analyticsEpoch,
  daysUntilNextEpoch,
  dueRotationNotice,
  epochSecretName,
  incomingEpoch,
  isRotationDay,
  rotationNoticeKey,
} from "./epoch";

const utc = (iso: string): Date => new Date(iso);

describe("analyticsEpoch", () => {
  test("is the UTC calendar year", () => {
    expect(analyticsEpoch(utc("2026-07-10T12:00:00Z"))).toBe("2026");
    expect(analyticsEpoch(utc("2026-01-01T00:00:00Z"))).toBe("2026");
    expect(analyticsEpoch(utc("2026-12-31T23:59:59Z"))).toBe("2026");
  });

  test("uses UTC, not local time, so a day never splits across two salts", () => {
    // Both signs, deliberately, because the test runner's own timezone decides which one bites.
    // A moment late on 31 December is already next year in any positive offset; a moment early on
    // 1 January is still last year in any negative one. Reading the clock locally passes one of
    // these wherever it runs, so a single case would make the suite's answer depend on the
    // machine, and a reader two hours east would silently hash under next year's secret.
    expect(analyticsEpoch(utc("2026-12-31T23:30:00Z"))).toBe("2026");
    expect(analyticsEpoch(utc("2027-01-01T00:30:00Z"))).toBe("2027");
    expect(analyticsEpoch(utc("2026-12-31T21:30:00Z"))).toBe("2026");
  });

  test("names the secret after the epoch", () => {
    expect(epochSecretName("2026")).toBe("ANALYTICS_SECRET_2026");
  });
});

describe("daysUntilNextEpoch", () => {
  test("counts whole UTC days to 1 January", () => {
    expect(daysUntilNextEpoch(utc("2026-12-31T00:00:00Z"))).toBe(1);
    expect(daysUntilNextEpoch(utc("2026-12-31T23:59:59Z"))).toBe(1);
    expect(daysUntilNextEpoch(utc("2026-12-30T08:00:00Z"))).toBe(2);
    expect(daysUntilNextEpoch(utc("2026-12-25T08:00:00Z"))).toBe(7);
  });

  test("is a full year on the rotation day itself", () => {
    expect(daysUntilNextEpoch(utc("2026-01-01T00:00:00Z"))).toBe(365);
  });

  test("handles the leap year", () => {
    // 2028 is a leap year, so 1 Jan 2028 to 1 Jan 2029 is 366 days.
    expect(daysUntilNextEpoch(utc("2028-01-01T00:00:00Z"))).toBe(366);
    expect(daysUntilNextEpoch(utc("2028-12-25T00:00:00Z"))).toBe(7);
  });
});

describe("dueRotationNotice", () => {
  test("warns a week out, two days out, and on the day", () => {
    expect(dueRotationNotice(utc("2026-12-25T09:00:00Z"))).toBe(7);
    expect(dueRotationNotice(utc("2026-12-30T09:00:00Z"))).toBe(2);
    expect(dueRotationNotice(utc("2027-01-01T09:00:00Z"))).toBe(0);
  });

  test("is silent on every other day", () => {
    expect(dueRotationNotice(utc("2026-07-10T09:00:00Z"))).toBeNull();
    expect(dueRotationNotice(utc("2026-12-24T09:00:00Z"))).toBeNull();
    expect(dueRotationNotice(utc("2026-12-26T09:00:00Z"))).toBeNull();
    expect(dueRotationNotice(utc("2026-12-31T09:00:00Z"))).toBeNull();
    expect(dueRotationNotice(utc("2027-01-02T09:00:00Z"))).toBeNull();
  });

  test("fires on the leap-year schedule too", () => {
    expect(dueRotationNotice(utc("2028-12-25T09:00:00Z"))).toBe(7);
    expect(dueRotationNotice(utc("2029-01-01T00:05:00Z"))).toBe(0);
  });

  test("isRotationDay is only 1 January", () => {
    expect(isRotationDay(utc("2027-01-01T23:59:00Z"))).toBe(true);
    expect(isRotationDay(utc("2027-01-02T00:00:00Z"))).toBe(false);
    expect(isRotationDay(utc("2026-12-31T23:59:00Z"))).toBe(false);
    // The first of a non-January month. Without this the month check can be deleted outright and
    // the whole suite stays green, and the epoch would appear to rotate twelve times a year.
    expect(isRotationDay(utc("2027-02-01T00:00:00Z"))).toBe(false);
  });
});

describe("rotationNoticeKey and incomingEpoch", () => {
  test("a December warning and the January notice both name the incoming epoch", () => {
    expect(incomingEpoch(utc("2026-12-25T09:00:00Z"), 7)).toBe("2027");
    expect(incomingEpoch(utc("2026-12-30T09:00:00Z"), 2)).toBe("2027");
    expect(incomingEpoch(utc("2027-01-01T09:00:00Z"), 0)).toBe("2027");
    // A second rotation, because all three cases above describe the same one: hardcoding this
    // function to return "2027" passed every test in the file. The value reaches the operator as
    // `epochSecretName(epoch)`, so a wrong year tells them to provision the wrong secret, and the
    // day they act on it is the day readers stop being counted.
    expect(incomingEpoch(utc("2027-12-25T09:00:00Z"), 7)).toBe("2028");
  });

  test("the key is stable across a fifteen-minute tick so a notice sends once", () => {
    const morning = rotationNoticeKey(utc("2026-12-25T09:00:00Z"), 7);
    const evening = rotationNoticeKey(utc("2026-12-25T21:45:00Z"), 7);
    expect(morning).toBe(evening);
    expect(morning).toBe("analytics_salt_notice:2027:7");
  });

  test("the three notices for one rotation are distinct keys", () => {
    const keys = new Set([
      rotationNoticeKey(utc("2026-12-25T09:00:00Z"), 7),
      rotationNoticeKey(utc("2026-12-30T09:00:00Z"), 2),
      rotationNoticeKey(utc("2027-01-01T09:00:00Z"), 0),
    ]);
    expect(keys.size).toBe(3);
  });

  test("next year's rotation does not reuse this year's keys", () => {
    expect(rotationNoticeKey(utc("2027-12-25T09:00:00Z"), 7)).toBe("analytics_salt_notice:2028:7");
  });
});
