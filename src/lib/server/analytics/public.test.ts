import { test, expect, mock, spyOn } from "bun:test";
test("annual and rolling windows preserve missing coverage, thresholds, rounding and key continuity", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { estimate } = await import("./public");
  const day = {
    day: "2026-01-01",
    key: "a",
    flags: [],
    status: "settled",
    failed: 0,
    unverified: 0,
  };
  const row = { readers: 29, reads: 25 };
  expect(estimate(row, [day])).toMatchObject({ status: "published", count: 25, incomplete: false });
  expect(estimate({ ...row, readers: 12345 }, [day])).toMatchObject({ count: 12300 });
  expect(estimate({ ...row, reads: 24 }, [day])).toMatchObject({ status: "below_floor" });
  expect(estimate({ ...row, reads: 24 }, [day], 30, false, true)).toEqual({
    status: "unavailable",
    reason: "missing_coverage",
  });
  expect(estimate(row, [day, { ...day, key: "b" }])).toMatchObject({
    reason: "key_continuity_lost",
  });
  expect(estimate(row, [{ ...day, flags: ["browser_ingest_unhealthy"] }])).toMatchObject({
    incomplete: true,
    degradedDays: 1,
  });
  expect(estimate({ ...row, broken: true }, [day])).toMatchObject({
    reason: "key_continuity_lost",
  });
});

test("daily readers require a settled matching sketch, both floors, and retained coverage", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { dailyReaders } = await import("./public");
  const day = {
    day: "2026-06-20",
    key: "k1",
    flags: [],
    status: "settled",
    failed: 0,
    unverified: 0,
  };
  const sketch = { day: day.day, key: "k1", readers: 29 };
  expect(dailyReaders(day, sketch, 25, null)).toBe(25);
  expect(dailyReaders(day, { ...sketch, readers: 12876 }, 30, null)).toBe(12800);
  expect(dailyReaders(day, sketch, 24, null)).toBeNull();
  expect(dailyReaders(day, { ...sketch, readers: 24 }, 100, null)).toBeNull();
  expect(dailyReaders(day, undefined, 100, null)).toBeNull();
  expect(dailyReaders({ ...day, status: "lost" }, sketch, 100, null)).toBeNull();
  expect(dailyReaders({ ...day, key: "k2" }, sketch, 100, null)).toBeNull();
  expect(dailyReaders({ ...day, key: "mixed" }, { ...sketch, key: "mixed" }, 100, null)).toBeNull();
  expect(dailyReaders(day, sketch, 100, day.day)).toBeNull();
  expect(dailyReaders(day, sketch, 100, "2026-06-19")).toBe(25);
});
test("the public fixture feeds reader charts at each scope and range, independently of the union", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { fixture } = await import("./fixtures");
  const { activity, activitySeries, STATS_RANGE_DAYS } = await import("../../stats/activity");
  for (const scope of ["site", "project", "doco"] as const) {
    const stats = fixture(scope);
    for (const width of STATS_RANGE_DAYS) {
      const points = activitySeries(stats, width, "uniqueReaders");
      expect(points).toHaveLength(width);
      expect(points.some((p) => p.value !== null && p.value >= 25)).toBe(true);
      expect(points.map((p) => p.value)).toEqual(
        stats.dailySeries.slice(-width).map((d) => d.uniqueReaders),
      );
      const window = stats.uniques.windows[width];
      if (window.status !== "published") throw Error("invalid fixture");
      expect(activity(stats, width, "uniqueReaders").value).toBe(window.count);
    }
    expect(activitySeries(stats, 90, "uniqueReaders")[44].value).toBeNull();
    const sample = stats.dailySeries[89];
    sample.uniqueReaders = null;
    expect(activitySeries(stats, 7, "uniqueReaders")[6]).toMatchObject({
      value: null,
      withheld: true,
    });
    sample.uniqueReaders = 50;
    sample.degradedClasses = ["hll_subjects"];
    expect(activitySeries(stats, 7, "uniqueReaders")[6].partial).toBe(true);
    expect(activitySeries(stats, 7, "reads")[6].partial).toBe(false);
  }
});

test("daily version activity publishes only complete splits, with a separate floor per version", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const { versionSeries } = await import("./public");
  const { fixture } = await import("./fixtures");
  const { versionActivity, hasVersionActivity } = await import("../../stats/activity");
  const stats = fixture("doco");
  for (const range of [7, 30, 90] as const) {
    for (const metric of ["reads", "actions", "pageViews", "aiFetches"] as const) {
      const series = versionActivity(stats, range, metric);
      expect(series.length).toBe(range);
      expect(hasVersionActivity(series)).toBe(true);
      for (const d of series) {
        if (d.versions === null) continue;
        expect(d.versions.every((v) => v.n >= 25)).toBe(true);
        expect(stats.dailySeries.find((p) => p.day === d.day)?.[metric]).toBe(
          d.versions.reduce((total, v) => total + v.n, 0),
        );
      }
    }
    expect(versionActivity(stats, range, "uniqueReaders")).toEqual([]);
    expect(versionActivity(fixture("site"), range, "reads")).toEqual([]);
  }
  const day = { ...stats.dailySeries[89], reads: 50 };
  const a = { day: day.day, versionId: "a", n: 25, metric: "reads" as const };
  const b = { ...a, versionId: "b" };
  expect(versionSeries([day], [a, b]).reads[0].versions).toHaveLength(2);
  expect(versionSeries([day], [a]).reads[0].versions).toBeNull();
  expect(
    versionSeries(
      [day],
      [
        { ...a, n: 24 },
        { ...b, n: 26 },
      ],
    ).reads[0].versions,
  ).toBeNull();
  expect(
    versionSeries([{ ...day, degradedClasses: ["doco_versions"] }], [a, b]).reads[0].versions,
  ).toBeNull();
  expect(versionSeries([{ ...day, coverage: "gap" }], [a, b]).reads[0].versions).toBeNull();
});

test("missing days make lifetime totals lower bounds without changing settled daily points", async () => {
  void mock.module("$env/dynamic/private", () => ({ env: {} }));
  const database = await import("../db");
  const { readSubjectStats } = await import("./public");
  const { partial } = await import("../../stats/degradation");
  const start = "2026-06-01",
    frontier = "2026-06-02";
  const day = {
    day: frontier,
    status: "settled",
    flags: [] as string[],
    failed: 0,
    unverified: 0,
    key: "key",
  };
  const records = [{ ...day, day: start }, day];
  const reads = { metric: "reads", bucket: "", n: 30 };
  const batch = spyOn(database, "executeHttpBatch").mockImplementation((queries) => {
    const rows: Record<string, unknown>[][] = queries.map(() => []);
    // The last day in the chart is still pending, outside the published interval.
    rows[0] = [{ eligible: true, start, frontier, end: "2026-06-03" }];
    rows[1] = records;
    rows[2] = [reads];
    rows[3] = [{ ...reads, day: frontier }];
    rows[8] = [{ ...reads, id: "v" }];
    rows[13] = [{ day: frontier, versionId: "v", metric: "reads", n: 30 }];
    return Promise.resolve(rows);
  });
  try {
    const read = (): ReturnType<typeof readSubjectStats> => readSubjectStats("doco", "doc");
    const complete = await read();
    expect(complete?.totals.degradedClasses).toEqual([]);
    expect(complete?.byVersionDegraded).toBe(false);
    records[0].flags = ["mcp"];
    const limited = await read();
    expect(limited?.byVersionBrowserDegraded).toBe(false);
    expect(limited?.byVersionMcpDegraded).toBe(true);
    records[0] = { ...day, day: start, status: "lost" };
    const lost = await read();
    expect(lost?.lostDaysTotal).toBe(1);
    expect(lost?.totals.degradedClasses).toEqual(["missing_day"]);
    expect(lost?.totals.reads).toBe(30);
    expect(lost?.dailySeries.at(-3)).toMatchObject({ coverage: "gap", reads: null });
    expect(lost?.dailySeries.at(-2)).toMatchObject({
      coverage: "settled",
      reads: 30,
      degradedClasses: [],
    });
    expect(lost?.dailyVersions?.reads.at(-2)?.versions).toEqual([{ versionId: "v", n: 30 }]);
    for (const field of ["headlines", "search", "versions", "mcp"] as const)
      expect(partial(lost?.totals.degradedClasses ?? [], field)).toBe(true);
    expect(lost).toMatchObject({
      byVersionBrowserDegraded: true,
      byVersionMcpDegraded: true,
      byVersionDegraded: true,
    });
    records.shift();
    expect((await read())?.totals.degradedClasses).toEqual(lost?.totals.degradedClasses);
  } finally {
    batch.mockRestore();
  }
});
