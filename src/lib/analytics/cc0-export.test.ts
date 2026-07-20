import { describe, expect, test } from "bun:test";
import {
  filterCc0Counters,
  filterCc0DocoUniques,
  filterCc0ProjectUniques,
  filterCc0SiteUniques,
  filterCc0VersionUniques,
  type Cc0CounterRow,
} from "./cc0-export";
import { publishesUniqueCount } from "./subject-stats";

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

describe("CC0 counter suppression", () => {
  test("keeps plain totals for a quiet subject but drops every breakdown", () => {
    const rows = [
      row({ n: "1" }),
      row({ metric: "scroll_depth.bucket", bucket: "75-100", n: "1" }),
      row({ metric: "read_time.bucket", bucket: "3-10m", n: "1" }),
      row({ metric: "referrer.host", bucket: "example.com", n: "1" }),
    ];

    expect(filterCc0Counters(rows)).toEqual([rows[0]]);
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

    expect(filterCc0Counters(rows)).toEqual([rows[0], rows[1], rows[3]]);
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
});

describe("CC0 project unique suppression", () => {
  test("requires both project reads and cardinality to clear the floor", () => {
    const counters = [
      row({ subject_type: "project", subject_id: "eligible", n: "30" }),
      row({ subject_type: "project", subject_id: "small-audience", n: "24" }),
      row({ subject_type: "project", subject_id: "small-cardinality", n: "30" }),
    ];
    const uniques = [
      { project_id: "eligible", day: "2026-07-09", sketch_version: 1, cardinality: 25 },
      { project_id: "small-audience", day: "2026-07-09", sketch_version: 1, cardinality: 25 },
      { project_id: "small-cardinality", day: "2026-07-09", sketch_version: 1, cardinality: 24 },
    ];

    expect(filterCc0ProjectUniques(uniques, counters)).toEqual([uniques[0]]);
  });
});

describe("CC0 per-version unique suppression", () => {
  test("gates each version cardinality on its parent doco's reads and its own cardinality", () => {
    const counters = [
      row({ subject_id: "busy-doco", n: "30" }),
      row({ subject_id: "quiet-doco", n: "24" }),
    ];
    const uniques = [
      {
        doco_id: "busy-doco",
        version_id: "v1",
        day: "2026-07-09",
        sketch_version: 1,
        cardinality: 25,
      },
      {
        doco_id: "busy-doco",
        version_id: "v2",
        day: "2026-07-09",
        sketch_version: 1,
        cardinality: 24,
      },
      {
        doco_id: "quiet-doco",
        version_id: "v1",
        day: "2026-07-09",
        sketch_version: 1,
        cardinality: 25,
      },
    ];

    expect(filterCc0VersionUniques(uniques, counters)).toEqual([uniques[0]]);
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
