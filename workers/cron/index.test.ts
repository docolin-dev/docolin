import { describe, expect, test } from "bun:test";
import { isUnhealthy } from "./index";

// The analytics jobs answer 200 with a body that says what happened, because one bad day among
// several is not a failed run. `ctx.waitUntil` settles every job and never rethrows, so the
// Cloudflare cron dashboard shows success whatever happened, and a `console.log` is not something
// anyone finds. Reading the body here is the whole health signal this feature has.
const HEALTHY = JSON.stringify({
  initialCursor: "2026-07-07",
  cursor: "2026-07-09",
  rolled: ["2026-07-08", "2026-07-09"],
  failed: [],
  abandonedDays: [],
  abandonedBefore: null,
  lagDays: 1,
  dropped: [],
  partitionError: null,
  rotationNotice: null,
  perturbSecretState: "ok",
  warnings: [],
});

const withField = (field: string, value: unknown): string =>
  JSON.stringify({ ...(JSON.parse(HEALTHY) as Record<string, unknown>), [field]: value });

describe("isUnhealthy", () => {
  test("a good run is quiet", () => {
    // Every field present and empty. If this read as trouble the signal would be worthless: an
    // operator filtering to level=error would see one line an hour and stop looking.
    expect(isUnhealthy(HEALTHY)).toBe(false);
  });

  test("names each thing that goes wrong without failing the run", () => {
    expect(isUnhealthy(withField("failed", ["2026-07-08"]))).toBe(true);
    expect(isUnhealthy(withField("abandonedDays", ["2026-07-08"]))).toBe(true);
    expect(isUnhealthy(withField("abandonedBefore", "2026-05-21"))).toBe(true);
    expect(isUnhealthy(withField("partitionError", "relation does not exist"))).toBe(true);
    expect(isUnhealthy(withField("rotationNotice", "analytics_rotation:2027:7"))).toBe(true);
    expect(isUnhealthy(withField("perturbSecretState", "missing"))).toBe(true);
    expect(isUnhealthy(withField("perturbSecretState", "changed"))).toBe(true);
    expect(isUnhealthy(withField("waitingForRollup", true))).toBe(true);
  });

  test("carries the failures that have no field of their own", () => {
    // The one this exists for: a day with reads and not one unique reader is what an unprovisioned
    // edge epoch secret looks like, and that secret's name contains the UTC year, so the state
    // recurs every 1 January. It was a console.error in the app Worker, which `ctx.waitUntil`
    // settles and never rethrows, so it reached no channel at all.
    expect(
      isUnhealthy(
        withField("warnings", [
          "Analytics recorded page reads for 2027-01-01 and not one unique reader.",
        ]),
      ),
    ).toBe(true);
    // Not derivable downstream, which is why it has to ride in the body: `rolled[].counters` is a
    // write count, not human page requests, so `counters > 0 && sketches === 0` would fire on every
    // crawler-only day, and a crawler-only day is healthy.
    expect(
      isUnhealthy(withField("rolled", [{ day: "2026-07-08", counters: 12, sketches: 0 }])),
    ).toBe(false);
  });

  test("an empty warnings list is not a warning", () => {
    // Present and empty on every healthy tick. If this read as trouble the signal would be worthless.
    expect(isUnhealthy(withField("warnings", []))).toBe(false);
  });

  test("an empty string is not a report, so a present-but-blank field stays quiet", () => {
    // `said()` checks the length as well as the type. Without that, an endpoint answering
    // `rotationNotice: ""` would log an error on every hourly tick forever, which is the
    // alarm fatigue this signal exists to avoid.
    expect(isUnhealthy(withField("rotationNotice", ""))).toBe(false);
    expect(isUnhealthy(withField("partitionError", ""))).toBe(false);
    expect(isUnhealthy(withField("abandonedBefore", ""))).toBe(false);
  });

  test("tolerates the lag the rollup is designed to carry, and not more", () => {
    // A healthy rollup reports 0; 1 only means the UTC day turned before this hour's tick reached
    // it, so flagging that would cry wolf daily. Beyond that it is not catching up, which no other
    // field in the body says.
    expect(isUnhealthy(withField("lagDays", 0))).toBe(false);
    expect(isUnhealthy(withField("lagDays", 1))).toBe(false);
    expect(isUnhealthy(withField("lagDays", 2))).toBe(true);
    expect(isUnhealthy(withField("lagDays", 89))).toBe(true);
  });

  test("a body that is not ours reads as healthy rather than as trouble", () => {
    // An infrastructure error page upstream of the handler arrives as HTML with a platform-issued
    // 200. It is logged verbatim either way; calling it unhealthy here would only mislabel it.
    expect(isUnhealthy("<!doctype html><title>502</title>")).toBe(false);
    expect(isUnhealthy("")).toBe(false);
    expect(isUnhealthy("null")).toBe(false);
  });

  test("the export's own shape is understood, not just the rollup's", () => {
    // The two endpoints answer different objects and neither carries the other's fields. The
    // export walks its own cursor, so it reports the days it published, not a single day.
    expect(
      isUnhealthy(JSON.stringify({ target: "2026-07-06", exported: ["2026-07-06"], revised: [] })),
    ).toBe(false);
    // Nothing to publish yet is the ordinary state for most of a day, not trouble.
    expect(isUnhealthy(JSON.stringify({ target: "2026-07-06", exported: [], revised: [] }))).toBe(
      false,
    );
    expect(
      isUnhealthy(JSON.stringify({ target: "2026-07-06", exported: [], waitingForRollup: true })),
    ).toBe(true);
  });
});
