import { describe, expect, test } from "bun:test";
import { VERSION_DIMENSION } from "./events";
import {
  BREAKDOWN_K,
  buildBreakdowns,
  COUNTRY_BREAKDOWN_METRIC,
  coversWholeMetric,
  hasActivity,
  publishableBuckets,
  hasVersionActivity,
  publishesRemainder,
  publishesVersionSplit,
} from "./subject-stats";

describe("coversWholeMetric", () => {
  test("claims the version split and no other breakdown", () => {
    expect(coversWholeMetric(`page_request.${VERSION_DIMENSION}`)).toBe(true);
    expect(coversWholeMetric(`read.${VERSION_DIMENSION}`)).toBe(true);
    // The rollup writes these for every observation of their event, so asking them to add up can
    // never withhold one the floor would have published, and `bot_family` shows why asking anyway
    // is not free: it is written for bots alone, so its buckets fall short of the request total by
    // every human visit and the breakdown would be withheld permanently.
    expect(coversWholeMetric("page_request.bot_family")).toBe(false);
    expect(coversWholeMetric("page_request.ua_class")).toBe(false);
    expect(coversWholeMetric(COUNTRY_BREAKDOWN_METRIC)).toBe(false);
    expect(coversWholeMetric("read_time.bucket")).toBe(false);
  });
});

const BUSY = BREAKDOWN_K * 100;

describe("buildBreakdowns", () => {
  test("the total counts withheld buckets, so shares do not sum to 100%", () => {
    // The long tail is the whole point: 30 referrer hosts with one read each are individually
    // unpublishable, but together they are more traffic than the one host that clears the floor.
    // Summing only the survivors would report that host as 100% of referrals.
    const tail = Array.from({ length: 30 }, (_, index) => ({
      metric: "referrer.host",
      bucket: `host-${String(index)}.example`,
      n: 1,
    }));
    const breakdowns = buildBreakdowns(
      [{ metric: "referrer.host", bucket: "example.com", n: 25 }, ...tail],
      BUSY,
    );

    expect(breakdowns["referrer.host"]).toEqual({
      total: 55,
      rows: [{ bucket: "example.com", n: 25 }],
    });
  });

  test("never emits one bucket twice, however many rows map onto it", () => {
    // The read path renames every referrer host that has not earned a name to one sentinel, so
    // several rows arrive sharing a bucket. The distribution is rendered by a keyed each, and
    // Svelte throws each_key_duplicate in production, with no boundary anywhere in the app: two
    // rows with one name is a blank page, not a cosmetic problem.
    const breakdowns = buildBreakdowns(
      [
        { metric: "referrer.host", bucket: "OTHER", n: 900 },
        { metric: "referrer.host", bucket: "OTHER", n: 400 },
        { metric: "referrer.host", bucket: "OTHER", n: 300 },
      ],
      BUSY,
    );

    expect(breakdowns["referrer.host"]?.rows).toEqual([{ bucket: "OTHER", n: 1600 }]);
  });

  test("a remainder that would name one bucket is not published", () => {
    // The ladders are fixed and public, so publishing a total that includes exactly one withheld
    // band hands back its count by subtraction and its name by elimination. Three of four scroll
    // bands published beside a total of 108 says "3 readers reached 75-100%".
    const breakdowns = buildBreakdowns(
      [
        { metric: "scroll_depth.bucket", bucket: "0-25", n: 40 },
        { metric: "scroll_depth.bucket", bucket: "25-50", n: 35 },
        { metric: "scroll_depth.bucket", bucket: "50-75", n: 30 },
        { metric: "scroll_depth.bucket", bucket: "75-100", n: 3 },
      ],
      BUSY,
    );

    // Shrinking this distribution's own total is not enough, because the event's plain total is
    // the same number and is published beside it. Nothing may be published for the metric.
    expect(breakdowns["scroll_depth.bucket"]?.rows).toEqual([]);
  });

  test("an open vocabulary still publishes what clears the floor", () => {
    // A referrer host nobody can enumerate is the opposite case: a residual there says only that
    // other sites sent readers, which names none of them.
    const breakdowns = buildBreakdowns(
      [
        { metric: "referrer.host", bucket: "news.example", n: 400 },
        { metric: "referrer.host", bucket: "small.example", n: 3 },
      ],
      BUSY,
    );

    // The total matters as much as the rows. A remainder of 3 is one host's exact count, so the
    // total shrinks to what is shown rather than publishing 403 beside a single 400.
    expect(breakdowns["referrer.host"]).toEqual({
      total: 400,
      rows: [{ bucket: "news.example", n: 400 }],
    });
  });

  test("a remainder is only drawn once it covers enough buckets to name none", () => {
    // Both directions, with literal counts, because this is the number that decides whether the
    // gap between a total and its rows is safe to show. At 24 it is one or two hosts and the
    // total has to shrink; at 25 it covers enough of them to name nobody and is worth drawing so
    // the published shares do not silently rescale to 100%.
    expect(publishesRemainder(BREAKDOWN_K - 1)).toBe(false);
    expect(publishesRemainder(BREAKDOWN_K)).toBe(true);
    expect(publishesRemainder(24)).toBe(false);
    expect(publishesRemainder(25)).toBe(true);
    expect(publishesRemainder(1)).toBe(false);
  });

  test("reports a metric that had data and published none, rather than hiding it", () => {
    // The caller drops these from the payload, but it can only tell "the floor held this back"
    // from "nobody did this" because they are reported here first.
    const breakdowns = buildBreakdowns(
      [
        { metric: "referrer.host", bucket: "a.example", n: 1 },
        { metric: "referrer.host", bucket: "b.example", n: 2 },
      ],
      BUSY,
    );

    // Its presence is the signal, not its numbers: a metric absent from this map was never
    // observed, and one present with no rows was observed and held back.
    expect(Object.hasOwn(breakdowns, "referrer.host")).toBe(true);
    expect(Object.hasOwn(breakdowns, "scroll_depth.bucket")).toBe(false);
    // The total stays whole when nothing is published. There are no shares to rescale, so
    // shrinking it would report a metric that saw three observations as having seen none, to the
    // MCP tool and to anyone else reading the figure rather than the rows.
    expect(breakdowns["referrer.host"]).toEqual({ total: 3, rows: [] });
  });

  test("a quiet subject publishes no bucket, however busy one bucket looks", () => {
    // The second gate. Without it a subject with 3 reads but 40 observations of one bucket would
    // still split, which is the profile the floor exists to prevent.
    const breakdowns = buildBreakdowns(
      [{ metric: "scroll_depth.bucket", bucket: "0-25", n: 40 }],
      BREAKDOWN_K - 1,
    );

    expect(breakdowns["scroll_depth.bucket"]?.rows).toEqual([]);
  });

  test("orders buckets largest first, breaking ties by name", () => {
    // The stored rows have no order of their own, and the MCP tool publishes the first eight as
    // topBuckets, so an unsorted or reversed list reports the smallest buckets as the biggest.
    const breakdowns = buildBreakdowns(
      [
        { metric: "referrer.host", bucket: "small.example", n: 30 },
        { metric: "referrer.host", bucket: "largest.example", n: 900 },
        { metric: "referrer.host", bucket: "b-tie.example", n: 100 },
        { metric: "referrer.host", bucket: "a-tie.example", n: 100 },
      ],
      BUSY,
    );

    expect(breakdowns["referrer.host"]?.rows.map((row) => row.bucket)).toEqual([
      "largest.example",
      "a-tie.example",
      "b-tie.example",
      "small.example",
    ]);
  });

  test("the bucketless total row is not mistaken for a bucket", () => {
    const breakdowns = buildBreakdowns(
      [
        { metric: "referrer.host", bucket: "", n: 900 },
        { metric: "referrer.host", bucket: "example.com", n: 30 },
      ],
      BUSY,
    );

    expect(breakdowns["referrer.host"]).toEqual({
      total: 30,
      rows: [{ bucket: "example.com", n: 30 }],
    });
  });
});

describe("which metrics may publish a partial set of buckets", () => {
  const partial = (metric: string): boolean =>
    publishableBuckets(metric, [10, 100], (n) => n >= BREAKDOWN_K).length > 0;

  test("every vocabulary a reader cannot enumerate", () => {
    // Only the referrer metric was pinned, so the leak direction was covered and this one was
    // not: dropping any of these silently flips it to whole-or-nothing and it stops publishing
    // anything partial, which looks like a breakdown that just went quiet.
    for (const metric of [
      "referrer.host",
      "tab_choice.bucket",
      "kind_click.bucket",
      "search_run.bucket",
      "search_zero.bucket",
    ]) {
      expect([metric, partial(metric)]).toEqual([metric, true]);
    }
  });

  test("and nothing drawn from a list published in this repository", () => {
    // The stricter rule is the default, so a metric added without a decision gets it.
    for (const metric of [
      "scroll_depth.bucket",
      "read_time.bucket",
      COUNTRY_BREAKDOWN_METRIC,
      "search_click.rank",
      "read.version",
      "a_metric_nobody_has_classified_yet",
    ]) {
      expect([metric, partial(metric)]).toEqual([metric, false]);
    }
  });
});

describe("hasActivity", () => {
  test("a quiet day is not activity, however many of them there are", () => {
    // The series is filled to its full length with zeroes, so every day carries a value and
    // "has a value" answers yes for a subject nothing has ever happened to. The chart then draws
    // an empty frame where the page should say in words that there is nothing yet.
    expect(hasActivity([{ value: 0 }, { value: 0 }, { value: 0 }])).toBe(false);
    expect(hasActivity([])).toBe(false);
  });

  test("a withheld day is not activity either", () => {
    // Null is the unique series' withheld day. It is not evidence of traffic, so a series of
    // nothing but withheld days must not offer a chart.
    expect(hasActivity([{ value: null }, { value: null }])).toBe(false);
  });

  test("one day with a positive value is activity", () => {
    expect(hasActivity([{ value: null }, { value: 0 }, { value: 30 }])).toBe(true);
  });
});

describe("publishesVersionSplit", () => {
  test("publishes only when every version on the day clears the floor", () => {
    // A doco's versions are public, so publishing the ones that cleared the floor beside the ones
    // dropped says which versions were quiet.
    expect(publishesVersionSplit([30, 40])).toBe(true);
    expect(publishesVersionSplit([30, BREAKDOWN_K - 1])).toBe(false);
    expect(publishesVersionSplit([25, 25])).toBe(true);
    expect(publishesVersionSplit([24, 900])).toBe(false);
  });

  test("a day with no versions has no split to publish", () => {
    expect(publishesVersionSplit([])).toBe(false);
  });
});

describe("hasVersionActivity", () => {
  test("a quiet day is not activity, however many of them there are", () => {
    // The distinction the two callers must agree on. A withheld day is null and a day with no
    // traffic is an empty array, so a predicate that only asks "not null" answers yes for a
    // metric a doco has never seen, and the page keeps offering a chart with nothing in it.
    expect(hasVersionActivity([{ day: "2026-08-01", versions: [] }])).toBe(false);
    expect(
      hasVersionActivity([
        { day: "2026-08-01", versions: null },
        { day: "2026-08-02", versions: [] },
      ]),
    ).toBe(false);
  });

  test("one published day with a non-zero version is activity", () => {
    expect(
      hasVersionActivity([
        { day: "2026-08-01", versions: null },
        { day: "2026-08-02", versions: [{ versionId: "version-1", n: 30 }] },
      ]),
    ).toBe(true);
  });

  test("a published split that is all zeroes is not activity", () => {
    expect(
      hasVersionActivity([{ day: "2026-08-01", versions: [{ versionId: "version-1", n: 0 }] }]),
    ).toBe(false);
  });
});
