import { counts, estimate, versionSeries, type VersionCount } from "./public";
import { plusDays, dayAt } from "./accumulator/storage";
import { applicable, metrics, categories } from "../../stats/quantize";
import { actions } from "../../stats/dimensions";
import type {
  PublicSubjectStats as Stats,
  DailyPoint,
  UniqueEstimateResult,
} from "../../stats/types";

// Deterministic fictitious activity for local UI development. No mutations or live reads.
export function fixture(scope: Stats["scope"]): Stats {
  const end = plusDays(dayAt(Date.now()), -1),
    start = plusDays(end, -89);
  const scale = scope === "site" ? 19 : scope === "project" ? 6 : 4;
  const dailySeries = Array.from({ length: 90 }, (_, i): DailyPoint => {
    const day = plusDays(start, i);
    const base = Math.round(
      scale *
        (75 + i * 1.25 + 20 * Math.sin(i * 1.8) + 32 * Math.cos(i / 4) + (i === 74 ? 120 : 0)) *
        ([0, 6].includes(new Date(day).getUTCDay()) ? 0.64 : 1),
    );
    const missing = i === 44;
    const reads = Math.round(base * (0.46 + 0.11 * Math.sin(i)));
    const result = estimate({ readers: base * (0.58 + 0.08 * Math.cos(i * 0.6)), reads }, [
      {
        day,
        status: missing ? "lost" : "settled",
        flags: [],
        key: "example",
        failed: 0,
        unverified: 0,
      },
    ]);
    const numbers = counts(
      scope,
      actions.map((bucket, j) => ({
        metric: "actions",
        bucket,
        n: Math.floor(base / (14 + 11 * j)),
      })),
    );
    return {
      day,
      coverage: missing ? "gap" : "settled",
      degradedClasses: i === 67 ? ["mcp"] : [],
      unverifiedSlots: 0,
      failedSlots: 0,
      ...numbers,
      actions: missing ? null : numbers.actions,
      actionCounts: missing ? null : numbers.actionCounts,
      pageViews: missing ? null : base,
      reads: missing ? null : reads,
      uniqueReaders: result.status === "published" ? result.count : null,
      aiFetches: missing ? null : Math.round(base * (0.34 + 0.18 * Math.cos(i / 3))),
      searchClicks: missing ? null : Math.floor(base / 5),
      searchImpressions: missing ? null : Math.round(base * 1.62),
      ...(scope === "site"
        ? {
            searches: missing ? null : Math.round(base * 0.62),
            searchZeros: missing ? null : Math.floor(base * 0.019),
          }
        : {}),
    };
  });
  const totals = counts(scope, []);
  for (const d of dailySeries) {
    for (const k of [
      "pageViews",
      "reads",
      "aiFetches",
      "actions",
      "searchClicks",
      "searchImpressions",
      "searches",
      "searchZeros",
    ] as const)
      if (totals[k] !== undefined) totals[k] += d[k] ?? 0;
    for (const k of actions) totals.actionCounts[k] += d.actionCounts?.[k] ?? 0;
  }
  const unique = (days: number): UniqueEstimateResult => ({
    status: "published",
    count: Math.floor((scale * days * (days === 7 ? 75 : days === 30 ? 65 : 50)) / 5) * 5,
    effectiveWindowDays: days,
    incomplete: days === 90,
    lostDays: days === 90 ? 1 : 0,
    degradedDays: 0,
  });
  const byVersion = Array.from({ length: 4 }, (_, i) => ({
    versionId: "57d6cd9" + String(i) + "-270b-44b4-bd91-73e6735df16a",
    pageViews: 0,
    reads: 0,
    aiFetches: 0,
    actions: 0,
  }));
  const versionCounts: VersionCount[] = [];
  // Synthetic releases gradually displace their predecessors. Every activity
  // unit belongs to one version that had already shipped on that date.
  for (const [i, d] of dailySeries.entries()) {
    const newest = Math.max(0, 3 - Math.floor(i / 17));
    for (const metric of ["pageViews", "reads", "aiFetches", "actions"] as const) {
      const n = d[metric] ?? 0;
      const active = byVersion.slice(newest, newest + Math.max(1, Math.min(4, Math.floor(n / 70))));
      let left = n;
      for (const [j, v] of active.entries()) {
        const value =
          j === active.length - 1 ? left : Math.floor(left * (0.46 + 0.1 * Math.sin(i / 6 + j)));
        v[metric] += value;
        left -= value;
        if (value) versionCounts.push({ day: d.day, versionId: v.versionId, n: value, metric });
      }
    }
  }
  const versions = byVersion.map(({ versionId }, i) => ({
    versionId,
    versionTag: "v" + String(4 - i) + ".0",
    versionNumber: 4 - i,
    publishedDay: plusDays(start, (3 - i) * 17),
    score: [938, 851, 796, 714][i],
  }));
  return {
    schemaVersion: 1,
    scope,
    asOfDay: end,
    collectionStartDay: start,
    breakdownsStartDay: start,
    settledDaysTotal: 89,
    lostDaysTotal: 1,
    incompleteDaysTotal: 2,
    missingDays90d: [dailySeries[44].day],
    dailySeries,
    totals: { ...totals, status: "published", degradedClasses: ["mcp", "missing_day"] },
    uniques: {
      windows: { 7: unique(7), 30: unique(30), 90: unique(90) },
      byYear: [{ year: Number(end.slice(0, 4)), result: unique(90) }],
    },
    breakdowns: {
      status: "published",
      quantizationStep: 25,
      reservedSlack: 25,
      omittedReasons: {},
      metrics: Object.fromEntries(
        metrics
          .filter((k) => applicable(scope, k))
          .map((k, i) => [
            k,
            {
              asOfDay: plusDays(end, -(i % 5)),
              buckets: categories[k].slice(0, 6).map((key, j) => ({
                key,
                count: Math.max(1, Math.floor((scale * (66 - i * 4)) / (j + 1) ** 1.65)) * 25,
              })),
              other: null,
            },
          ]),
      ),
    },
    ...(scope === "doco"
      ? {
          byVersion,
          dailyVersions: versionSeries(dailySeries, versionCounts),
          evidence: {
            title: "Install Fedora Workstation",
            versions,
            latest: versions[0],
            totalStamps: 264,
            outcomes: { worked: 216, workedWithCaveats: 34, didNotWork: 14 },
            sources: { web: 185, agent: 79 },
          },
          byVersionPolicy: { maxVersions: 50, order: "most_recent_created_at_desc" },
          byVersionBrowserDegraded: true,
          byVersionMcpDegraded: true,
          byVersionDegraded: true,
          pangoHistory: {
            observedThroughDay: end,
            missingDays: [],
            points: versions.flatMap(({ versionId, publishedDay, score }, i) =>
              Array.from({ length: 9 }, (_, j) => ({
                versionId,
                day: plusDays(publishedDay, Math.floor((j * (38 + 17 * i)) / 8)),
                score:
                  j === 8 ? score : Math.round(score - 125 + j * 15 + Math.sin(i + j * 1.7) * 42),
                stampCount: 8 + j * 7 + i,
              })),
            ),
          },
        }
      : {}),
  };
}
