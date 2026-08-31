import { describe, expect, test } from "bun:test";
import {
  breakdownEligibleSubjects,
  filterCc0Counters,
  filterCc0DocoUniques,
  filterCc0SiteUniques,
  filterCc0VersionUniques,
  type Cc0CounterRow,
  type Cc0DocoUniqueRow,
  type Cc0ProjectUniqueRow,
  type Cc0SiteUniqueRow,
  type Cc0VersionUniqueRow,
} from "./cc0-export";
import { joinKeyParts } from "./key-separator";
import { BREAKDOWN_K, publishesUniqueCount } from "./subject-stats";

function row(overrides: Partial<Cc0CounterRow>): Cc0CounterRow {
  return {
    subject_type: "doco",
    subject_id: "doco-1",
    day: "2026-07-09",
    metric: "read",
    bucket: "",
    n: "1",
    ...overrides,
  };
}

/** A doco whose reader count clears the floor, so only the per-row gates are under test. */
const READ_ENOUGH = breakdownEligibleSubjects(
  [{ doco_id: "doco-1", day: "2026-07-09", sketch_version: 1, cardinality: 40 }],
  [],
  [],
);

describe("CC0 counter suppression", () => {
  test("a fixed ladder is exported whole or not at all", () => {
    // The export carries each metric's own total beside its buckets, and that total is their
    // exact sum. Three of four scroll bands published beside a total of 400 states the fourth
    // band's count by subtraction and its name from the SCROLL_BUCKETS list in this repository.
    // The site refuses the same shape; the export must refuse it identically, because the same
    // reader can open both.
    const band = (bucket: string, n: number): Cc0CounterRow =>
      row({ metric: "scroll_depth.bucket", bucket, n: String(n) });
    const total = row({ metric: "scroll_depth", n: "400" });
    const rows = [
      row({ n: "400" }),
      total,
      band("0-25", 200),
      band("25-50", 120),
      band("50-75", 73),
      band("75-100", 7),
    ];

    const kept = filterCc0Counters(rows, READ_ENOUGH);
    expect(kept.filter((kept) => kept.bucket.length > 0)).toEqual([]);
    // The total stays: on its own it says how much the metric saw and names no band.
    expect(kept).toContain(total);
  });

  test("a ladder that does not account for its whole metric is withheld", () => {
    // A `.version` row is written only for an observation carrying a version the doco still has,
    // so a day can hold `read` = 100 with `read.version` = {v2: 90} and no row at all for the
    // other ten. Every bucket present clears the floor, so the ladder looks complete from the
    // buckets alone, but published beside the total it hands back ten reads for the version it
    // does not name, and a doco's versions are public. The site compares against the day's total
    // for this reason; the export sees the same rows and must answer the same way.
    const rows = [row({ n: "100" }), row({ metric: "read.version", bucket: "version-2", n: "90" })];

    expect(filterCc0Counters(rows, READ_ENOUGH).filter((kept) => kept.bucket.length > 0)).toEqual(
      [],
    );
  });

  test("a ladder that accounts for all of it is exported", () => {
    const rows = [
      row({ n: "100" }),
      row({ metric: "read.version", bucket: "version-1", n: "40" }),
      row({ metric: "read.version", bucket: "version-2", n: "60" }),
    ];

    expect(
      filterCc0Counters(rows, READ_ENOUGH)
        .filter((kept) => kept.bucket.length > 0)
        .map((kept) => kept.bucket),
    ).toEqual(["version-1", "version-2"]);
  });

  test("an open vocabulary still exports the hosts that cleared the floor", () => {
    // A referrer host nobody can enumerate is the opposite case: the residual says only that
    // other sites sent readers, which names none of them. Withholding these too would cost the
    // export its most useful rows for nothing.
    const named = row({ metric: "referrer.host", bucket: "news.example", n: "300" });
    const rows = [
      row({ n: "400" }),
      named,
      row({ metric: "referrer.host", bucket: "tiny.example", n: "3" }),
    ];

    expect(filterCc0Counters(rows, READ_ENOUGH).filter((kept) => kept.bucket.length > 0)).toEqual([
      named,
    ]);
  });

  test("sums rows that share a primary key, before the floor rather than after", () => {
    // The export route renames unearned referrer hosts to one sentinel BEFORE this runs, so
    // several rows genuinely arrive sharing (subject, day, metric, bucket), which is
    // analytics_counters' own primary key and the key this file names in every line. Two lines
    // sharing it is a unique violation for anyone loading the file. Merging has to happen before
    // the floor too: the site floors the merged bucket, so flooring the pieces would withhold a
    // bucket the site publishes, and the two would disagree about that day until someone noticed.
    const other = (n: number): Cc0CounterRow =>
      row({ metric: "referrer.host", bucket: "OTHER", n: String(n) });
    const kept = filterCc0Counters([row({ n: "500" }), other(20), other(20)], READ_ENOUGH);

    expect(kept.filter((r) => r.bucket === "OTHER")).toEqual([other(40)]);
  });

  test("keeps a count that a double would round", () => {
    // `n` is a bigint column carried as text so a count past 2^53 survives the round trip.
    // Summing through Number would undo exactly that.
    const huge = (n: string): Cc0CounterRow => row({ metric: "referrer.host", bucket: "OTHER", n });
    const kept = filterCc0Counters(
      [row({ n: "500" }), huge("9007199254740993"), huge("1")],
      READ_ENOUGH,
    );

    expect(kept.find((r) => r.bucket === "OTHER")?.n).toBe("9007199254740994");
  });

  test("never merges two days into one row", () => {
    // The caller passes one day, but the day is part of the key, and losing it would fold a
    // month of rows onto whichever day happened to be first.
    const day = (d: string, n: number): Cc0CounterRow =>
      row({ day: d, metric: "referrer.host", bucket: "OTHER", n: String(n) });
    const kept = filterCc0Counters(
      [
        row({ n: "500" }),
        row({ day: "2026-07-10", n: "500" }),
        day("2026-07-09", 30),
        day("2026-07-10", 40),
      ],
      READ_ENOUGH,
    );

    expect(kept.filter((r) => r.bucket === "OTHER").map((r) => [r.day, r.n])).toEqual([
      ["2026-07-09", "30"],
      ["2026-07-10", "40"],
    ]);
  });

  test("keeps plain totals for a quiet subject but drops every breakdown", () => {
    const rows = [
      row({ n: "1" }),
      row({ metric: "scroll_depth.bucket", bucket: "75-100", n: "1" }),
      row({ metric: "read_time.bucket", bucket: "3-10m", n: "1" }),
      row({ metric: "referrer.host", bucket: "example.com", n: "1" }),
    ];

    expect(filterCc0Counters(rows, READ_ENOUGH)).toEqual([rows[0]]);
  });

  test("holds a bucket to the subject's read total, not only to its own count", () => {
    // The second half of the double gate, and nothing exercised it: replacing the read total this
    // looks up with a huge constant left the whole suite green, because every other fixture whose
    // subject fails the read floor is already dropped by the eligibility gate first. Here the
    // subject IS eligible on readers and still must not publish, because 24 reads cannot support
    // a bucket claiming 40.
    const rows = [
      row({ n: "24" }),
      row({ metric: "scroll_depth.bucket", bucket: "0-25", n: "40" }),
    ];

    expect(filterCc0Counters(rows, READ_ENOUGH)).toEqual([rows[0]]);
  });

  test("requires both the subject and the individual bucket to clear the floor", () => {
    const rows = [
      row({ n: "80" }),
      row({ metric: "scroll_depth.bucket", bucket: "75-100", n: "25" }),
      row({ metric: "read_time.bucket", bucket: "3-10m", n: "24" }),
      row({ subject_id: "quiet", metric: "read", n: "24" }),
      row({
        subject_id: "quiet",
        metric: "referrer.host",
        bucket: "example.com",
        n: "25",
      }),
    ];

    expect(filterCc0Counters(rows, READ_ENOUGH)).toEqual([rows[0], rows[1], rows[3]]);
  });

  test("withholds breakdowns from a subject that reads clear but readers do not", () => {
    // The export must apply the SAME gate the website applies, or one publishes what the other
    // withholds. Gating on reads alone let 25 looped requests from ONE machine publish a quiet
    // subject's whole breakdown set into an object every consumer fetches before anyone could
    // withdraw it. A register costs an address prefix instead, which is dearer but not dear.
    const rows = [
      row({ n: "80" }),
      row({ metric: "referrer.host", bucket: "attacker.example", n: "40" }),
    ];
    const fewReaders = breakdownEligibleSubjects(
      [{ doco_id: "doco-1", day: "2026-07-09", sketch_version: 1, cardinality: 24 }],
      [],
      [],
    );

    expect(filterCc0Counters(rows, fewReaders)).toEqual([rows[0]]);
  });

  test("a subject with no sketch at all publishes totals only", () => {
    // Every `kind` subject: it aggregates docos and has no reader sketch of its own, so it can
    // never clear the reader floor and must not publish breakdowns on a read count alone.
    const rows = [
      row({ subject_type: "kind", subject_id: "os/linux", n: "500" }),
      row({
        subject_type: "kind",
        subject_id: "os/linux",
        metric: "referrer.host",
        bucket: "example.com",
        n: "300",
      }),
    ];

    expect(filterCc0Counters(rows, READ_ENOUGH)).toEqual([rows[0]]);
  });

  test("publishes a breakdown that describes only some of its event's observations", () => {
    // A bot family is recorded for bots alone, so these buckets fall short of the request total by
    // every human visit. Judging that shortfall against the parent total would withhold the
    // breakdown from every day it is written. Both buckets clear the floor.
    const rows = [
      row({ n: String(BREAKDOWN_K * 40) }),
      row({ metric: "page_request", n: String(BREAKDOWN_K * 40) }),
      row({ metric: "page_request.bot_family", bucket: "googlebot", n: String(BREAKDOWN_K * 2) }),
      row({ metric: "page_request.bot_family", bucket: "gptbot", n: String(BREAKDOWN_K * 2) }),
    ];

    expect(filterCc0Counters(rows, READ_ENOUGH)).toEqual(rows);
  });

  test("withholds a version split that does not account for every request", () => {
    // The other side of the same rule. A version IS recorded for every request the doco served,
    // so a split falling short of the total has a version missing from it, and a doco's versions
    // are public: publishing the rest states the missing one's count by subtraction.
    const rows = [
      row({ n: String(BREAKDOWN_K * 40) }),
      row({ metric: "page_request", n: String(BREAKDOWN_K * 40) }),
      row({ metric: "page_request.version", bucket: "v1", n: String(BREAKDOWN_K * 20) }),
      row({ metric: "page_request.version", bucket: "v2", n: String(BREAKDOWN_K * 10) }),
    ];

    expect(filterCc0Counters(rows, READ_ENOUGH)).toEqual([rows[0], rows[1]]);
  });
});

describe("breakdownEligibleSubjects", () => {
  // Each scope is its own branch and each was written separately, so each needs its own case:
  // covering one and assuming the others follow is how the site branch stayed unexecuted while
  // the doco branch was pinned.
  const site = (cardinality: number): Cc0SiteUniqueRow[] => [
    { day: "2026-07-09", sketch_version: 1, cardinality },
  ];
  const project = (cardinality: number): Cc0ProjectUniqueRow[] => [
    { project_id: "project-1", day: "2026-07-09", sketch_version: 1, cardinality },
  ];
  const doco = (cardinality: number): Cc0DocoUniqueRow[] => [
    { doco_id: "doco-1", day: "2026-07-09", sketch_version: 1, cardinality },
  ];

  test("holds every scope to the reader floor, and names the subject that clears it", () => {
    // The key, never the count. `filterCc0Counters` looks a row up as (subject_type, subject_id),
    // so a key built from the wrong field misses every time: the scope's breakdowns vanish from the
    // export while the site keeps showing them, and the two disagree about the same day.
    expect([...breakdownEligibleSubjects(doco(BREAKDOWN_K), [], [])]).toEqual([
      joinKeyParts("doco", "doco-1"),
    ]);
    expect([...breakdownEligibleSubjects(doco(BREAKDOWN_K - 1), [], [])]).toEqual([]);

    expect([...breakdownEligibleSubjects([], project(BREAKDOWN_K), [])]).toEqual([
      joinKeyParts("project", "project-1"),
    ]);
    expect([...breakdownEligibleSubjects([], project(BREAKDOWN_K - 1), [])]).toEqual([]);

    expect([...breakdownEligibleSubjects([], [], site(BREAKDOWN_K))]).toEqual([
      joinKeyParts("site", ""),
    ]);
    expect([...breakdownEligibleSubjects([], [], site(BREAKDOWN_K - 1))]).toEqual([]);
  });
});

describe("CC0 doco unique suppression", () => {
  test("requires both doco reads and cardinality to clear the floor", () => {
    const counters = [
      row({ subject_id: "eligible", n: "30" }),
      row({ subject_id: "small-audience", n: "24" }),
      row({ subject_id: "small-cardinality", n: "30" }),
    ];
    const uniques = [
      { doco_id: "eligible", day: "2026-07-09", sketch_version: 1, cardinality: 25 },
      { doco_id: "small-audience", day: "2026-07-09", sketch_version: 1, cardinality: 25 },
      { doco_id: "small-cardinality", day: "2026-07-09", sketch_version: 1, cardinality: 24 },
    ];

    expect(filterCc0DocoUniques(uniques, counters)).toEqual([uniques[0]]);
  });

  test("counts reads, not requests, towards the floor", () => {
    // Every other fixture gives its subject `read` as its only bucketless row, so a filter widened
    // to any metric reads back the same number and nothing fails. A doco that is fetched constantly
    // and read rarely is the case `publishesUniqueCount` exists for: the requests must not stand in
    // for readers, or its cardinality is published for a doco 24 people read.
    const counters = [
      row({ subject_id: "requested", metric: "read", n: "24" }),
      row({ subject_id: "requested", metric: "page_request", n: "40" }),
    ];
    const uniques = [
      { doco_id: "requested", day: "2026-07-09", sketch_version: 1, cardinality: 40 },
    ];

    expect(filterCc0DocoUniques(uniques, counters)).toEqual([]);
  });
});

describe("CC0 per-version unique suppression", () => {
  const version = (
    doco_id: string,
    version_id: string,
    cardinality: number,
  ): Cc0VersionUniqueRow => ({
    doco_id,
    version_id,
    day: "2026-07-09",
    sketch_version: 1,
    cardinality,
  });

  test("judges each day and each sketch generation as its own split", () => {
    // Every fixture in this block pins one day and one sketch version, so both halves of the
    // grouping key were free. Dropping either folds rows that must be judged apart into one
    // ladder: a version present under the old generation and absent under the new one would be
    // weighed against the wrong set, and one quiet day would suppress a busy day beside it.
    const counters = [row({ subject_id: "busy-doco", n: "30" })];
    const onDay = (day: string, versionId: string, cardinality: number): Cc0VersionUniqueRow => ({
      doco_id: "busy-doco",
      version_id: versionId,
      day,
      sketch_version: 1,
      cardinality,
    });

    // Monday's split is whole, Tuesday's is not. Merged, Monday would go down with Tuesday.
    const acrossDays = filterCc0VersionUniques(
      [
        onDay("2026-07-09", "v1", 30),
        onDay("2026-07-09", "v2", 40),
        onDay("2026-07-10", "v1", 30),
        onDay("2026-07-10", "v2", 24),
      ],
      counters,
    );
    expect(acrossDays.map((split) => split.day)).toEqual(["2026-07-09", "2026-07-09"]);

    // The same day under two generations: the complete one publishes, the short one does not.
    const acrossVersions = filterCc0VersionUniques(
      [
        { ...onDay("2026-07-09", "v1", 30), sketch_version: 1 },
        { ...onDay("2026-07-09", "v2", 40), sketch_version: 1 },
        { ...onDay("2026-07-09", "v1", 24), sketch_version: 2 },
      ],
      counters,
    );
    expect(acrossVersions.map((split) => split.sketch_version)).toEqual([1, 1]);
  });

  test("a day's version split is exported whole or not at all", () => {
    // A doco's versions are public, so exporting the one that cleared the floor beside the one it
    // dropped says the other version was quiet. The site refuses this shape for the same day, and
    // the two are read by the same person, so the export has to refuse it identically.
    const counters = [row({ subject_id: "busy-doco", n: "30" })];
    const split = [version("busy-doco", "v1", 25), version("busy-doco", "v2", 24)];

    expect(filterCc0VersionUniques(split, counters)).toEqual([]);
    expect(
      filterCc0VersionUniques(
        [version("busy-doco", "v1", 25), version("busy-doco", "v2", 26)],
        counters,
      ),
    ).toHaveLength(2);
  });

  test("gates the whole split on its parent doco's reads", () => {
    // A version has no read total of its own, so it borrows the doco's. Below the floor there the
    // split goes, however busy an individual version looks.
    const counters = [row({ subject_id: "quiet-doco", n: "24" })];

    expect(
      filterCc0VersionUniques(
        [version("quiet-doco", "v1", 25), version("quiet-doco", "v2", 30)],
        counters,
      ),
    ).toEqual([]);
  });

  test("judges each doco and day on its own", () => {
    const counters = [
      row({ subject_id: "busy-doco", n: "30" }),
      row({ subject_id: "other-doco", n: "30" }),
    ];
    const kept = filterCc0VersionUniques(
      [
        version("busy-doco", "v1", 25),
        version("busy-doco", "v2", 24),
        version("other-doco", "v1", 40),
      ],
      counters,
    );

    expect(kept.map((row) => row.doco_id)).toEqual(["other-doco"]);
  });
});

describe("the unique-count gate", () => {
  test("needs the cardinality and the reads over the same period, not either alone", () => {
    expect(publishesUniqueCount(25, 25)).toBe(true);
    // Uniques are written per page request while a read needs the dwell threshold, so a busy
    // but bouncy subject clears the cardinality without clearing reads. It stays withheld.
    expect(publishesUniqueCount(30, 8)).toBe(false);
    expect(publishesUniqueCount(24, 900)).toBe(false);
    expect(publishesUniqueCount(null, 900)).toBe(false);
  });
});

describe("CC0 site unique suppression", () => {
  test("gates the site-wide cardinality on the site read total (stored under the empty id)", () => {
    const busy = [
      row({ subject_type: "site", subject_id: "", n: "40" }),
      { day: "2026-07-09", sketch_version: 1, cardinality: 30 },
    ] as const;
    expect(filterCc0SiteUniques([busy[1]], [busy[0]])).toEqual([busy[1]]);

    // Cardinality below the floor is withheld even when the site is busy.
    const smallCardinality = { day: "2026-07-09", sketch_version: 1, cardinality: 24 };
    expect(filterCc0SiteUniques([smallCardinality], [busy[0]])).toEqual([]);

    // A quiet site day (few reads) is withheld even at a passing cardinality.
    const quietDay = row({ subject_type: "site", subject_id: "", n: "24" });
    expect(filterCc0SiteUniques([busy[1]], [quietDay])).toEqual([]);
  });
});
