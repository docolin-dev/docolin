import { describe, expect, test } from "bun:test";
import {
  CC0_COUNTERS,
  CC0_DOCO_UNIQUES,
  CC0_MANIFEST,
  CC0_PANGO_HISTORY,
  CC0_PROJECT_UNIQUES,
  CC0_SITE_UNIQUES,
  CC0_VERSION_UNIQUES,
  cc0LinesFrom,
  manifestRow,
  objectKeyFor,
  parseCc0,
  publishedRevision,
  refilterCc0,
  serializeCc0,
  stampManifest,
  type Cc0Line,
  type PublishedCounters,
} from "./cc0-lines";
import { BREAKDOWN_K, PERTURB_BOUND } from "./subject-stats";

const BUSY = BREAKDOWN_K * 40;
const DAY = "2026-07-09";

const counter = (over: Record<string, unknown> = {}): Cc0Line => ({
  table: CC0_COUNTERS,
  row: {
    subject_type: "doco",
    subject_id: "doco-1",
    day: DAY,
    metric: "read",
    bucket: "",
    n: String(BUSY),
    ...over,
  },
});

const manifest: Cc0Line = { table: CC0_MANIFEST, row: { date: DAY, revision: 1 } };
const docoUnique: Cc0Line = {
  table: CC0_DOCO_UNIQUES,
  row: { doco_id: "doco-1", day: DAY, sketch_version: 1, cardinality: BUSY },
};

describe("serializeCc0 and parseCc0", () => {
  test("round-trip preserves every line and its order", () => {
    const lines = [manifest, counter(), docoUnique];

    expect(parseCc0(serializeCc0(lines))).toEqual(lines);
  });

  test("a count past 2^53 survives as text", () => {
    // `n` is a bigint column carried as a JSON string. A round trip that parsed it as a number
    // would round it, and the export is the durable public record of that count.
    const huge = "9007199254740993";
    const parsed = parseCc0(serializeCc0([counter({ n: huge })]));

    expect((parsed[0].row as { n: string }).n).toBe(huge);
  });

  test("ends every object with a newline", () => {
    // A published format detail, not a formatting preference: consumers concatenate days, and
    // `wc -l` and a naive append both break on an object whose last line has no terminator. The
    // round-trip test cannot see it, because `parseCc0` discards empty lines either way.
    expect(serializeCc0([manifest, counter()]).endsWith("\n")).toBe(true);
  });

  test("refuses a line it cannot understand rather than dropping it", () => {
    // The caller republishes what it parsed, so a silently dropped line is data destroyed by a
    // mechanism whose whole purpose is to be safer than a rebuild. A missing `row` matters as much
    // as a missing `table`: the country rule dereferences it.
    expect(() => parseCc0('{"row":{}}\n')).toThrow();
    expect(() => parseCc0('{"table":7,"row":{}}\n')).toThrow();
    expect(() => parseCc0('{"table":"manifest"}\n')).toThrow();
    expect(() => parseCc0('{"table":"manifest","row":null}\n')).toThrow();
  });
});

describe("refilterCc0", () => {
  test("keeps a day today's rules still publish, in the same order", () => {
    const lines = [manifest, counter(), docoUnique];

    expect(refilterCc0(lines)).toEqual(lines);
  });

  test("merges counter rows that share a primary key instead of dropping them", () => {
    // The export's primary key is (subject, day, metric, bucket), and `mergedByKey` returns a NEW
    // object when it merges two rows under one. Selecting survivors out of the input by identity
    // would match neither original and emit neither, so a reissue would DELETE both counts rather
    // than summing them, and would report that as a successful withdrawal.
    const kept = refilterCc0([manifest, counter({ n: "100" }), counter({ n: "200" }), docoUnique]);
    const counters = kept.filter((line) => line.table === CC0_COUNTERS);

    expect(counters).toHaveLength(1);
    expect((counters[0].row as { n: string }).n).toBe("300");
  });

  test("withdraws a breakdown whose subject no longer clears the reader floor", () => {
    // The reissue case: the day was published when the rule was looser. Re-running the rules over
    // the published rows drops the breakdown and leaves the plain total, which is never floored.
    const quiet: Cc0Line = {
      table: CC0_DOCO_UNIQUES,
      row: { doco_id: "doco-1", day: DAY, sketch_version: 1, cardinality: 2 },
    };
    const kept = refilterCc0([
      manifest,
      counter(),
      counter({ metric: "referrer.host", bucket: "example.com", n: String(BUSY) }),
      quiet,
    ]);

    expect(kept.map((line) => line.table)).toEqual([CC0_MANIFEST, CC0_COUNTERS]);
    expect((kept[1].row as { metric: string }).metric).toBe("read");
  });

  test("carries every gated table through, not only the two with their own fixtures", () => {
    // Each of these routes through a different filter. Drop any one of them from the pipeline and
    // its whole table vanishes from every reissue, silently, and only a fixture that carries that
    // table would notice.
    const lines: Cc0Line[] = [
      manifest,
      counter(),
      docoUnique,
      {
        table: CC0_VERSION_UNIQUES,
        row: {
          doco_id: "doco-1",
          version_id: "v1",
          day: DAY,
          sketch_version: 1,
          cardinality: BUSY,
        },
      },
      counter({ subject_type: "project", subject_id: "p1" }),
      {
        table: CC0_PROJECT_UNIQUES,
        row: { project_id: "p1", day: DAY, sketch_version: 1, cardinality: BUSY },
      },
      counter({ subject_type: "site", subject_id: "" }),
      { table: CC0_SITE_UNIQUES, row: { day: DAY, sketch_version: 1, cardinality: BUSY } },
    ];

    expect(refilterCc0(lines).map((line) => line.table)).toEqual([
      CC0_MANIFEST,
      CC0_COUNTERS,
      CC0_COUNTERS,
      CC0_COUNTERS,
      CC0_DOCO_UNIQUES,
      CC0_VERSION_UNIQUES,
      CC0_PROJECT_UNIQUES,
      CC0_SITE_UNIQUES,
    ]);
  });

  test("withdraws a version, project and site cardinality the rules no longer publish", () => {
    // The mirror of the doco case above, and the reason it exists: proving these three tables
    // SURVIVE a reissue does not prove their filter still runs. Dropping any one of the three from
    // the pipeline leaves a cardinality today's rules withhold sitting in a permanently published
    // object, while the reissue reports the withdrawal as done.
    const quiet = (over: Record<string, unknown>): Record<string, unknown> => ({
      day: DAY,
      sketch_version: 1,
      cardinality: 2,
      ...over,
    });
    const kept = refilterCc0([
      manifest,
      counter(),
      docoUnique,
      { table: CC0_VERSION_UNIQUES, row: quiet({ doco_id: "doco-1", version_id: "v1" }) },
      counter({ subject_type: "project", subject_id: "p1" }),
      { table: CC0_PROJECT_UNIQUES, row: quiet({ project_id: "p1" }) },
      counter({ subject_type: "site", subject_id: "" }),
      { table: CC0_SITE_UNIQUES, row: quiet({}) },
    ]);

    expect(kept.map((line) => line.table)).toEqual([
      CC0_MANIFEST,
      CC0_COUNTERS,
      CC0_COUNTERS,
      CC0_COUNTERS,
      CC0_DOCO_UNIQUES,
    ]);
  });

  test("a second pass withdraws nothing, so an innocent reissue costs no revision", () => {
    // The property the whole design rests on. If re-filtering were not a fixed point, every
    // reissue would withdraw a little more real data and report it as a correction.
    const lines = [
      manifest,
      counter(),
      counter({ metric: "referrer.host", bucket: "a.example", n: String(BUSY) }),
      counter({ metric: "referrer.host", bucket: "b.example", n: "2" }),
      docoUnique,
    ];
    const once = refilterCc0(lines);

    expect(once.length).toBeLessThan(lines.length);
    expect(refilterCc0(once)).toEqual(once);
  });

  test("passes through a table it has no rule for", () => {
    // Pango history carries no reader, so there is nothing to floor and nothing to withdraw.
    const pango: Cc0Line = { table: CC0_PANGO_HISTORY, row: { version_id: "v1", score: 920 } };

    expect(refilterCc0([manifest, pango])).toEqual([manifest, pango]);
  });

  test("refuses a table this build does not know, rather than dropping it", () => {
    // The reissue rebuilds the object from what survives the rules, so an unrecognised table would
    // vanish, the content comparison would see a change, and the run would report a successful
    // withdrawal of rows it merely lost. Reachable by renaming a table constant after days have
    // been published under the old name, and the source partitions have usually aged out by then.
    expect(() =>
      refilterCc0([manifest, counter(), { table: "search_terms_daily", row: { term: "x" } }]),
    ).toThrow();
  });

  test("refuses an object with no manifest", () => {
    // Every republished object must carry a manifest, and the caller restamps it by table rather
    // than by position. An object without one is not something this code wrote.
    expect(() => refilterCc0([counter()])).toThrow();
  });
});

describe("objectKeyFor", () => {
  test("puts a day at its one documented address", () => {
    // The address is published in the analytics doco and there is no archive of superseded
    // revisions, so this string is a promise to consumers, not an implementation detail.
    expect(objectKeyFor(DAY)).toBe("analytics/cc0/2026-07-09.ndjson.gz");
  });
});

describe("manifestRow", () => {
  test("states the floor the object was actually filtered at, and names its format", () => {
    // `breakdownFloor` is read straight from `BREAKDOWN_K`, so a floor that moves cannot leave every
    // published day claiming the old one; a consumer has no other way to know what was withheld.
    // `license` and `format` are the two strings a consumer keys off to know what it is holding, and
    // there is no archive of superseded revisions to compare against, so both are pinned here.
    const row = manifestRow(DAY, 1, null, null) as Record<string, unknown>;

    expect([row.date, row.license, row.format, row.breakdownFloor]).toEqual([
      DAY,
      "CC0-1.0",
      "docolin-analytics-v1",
      BREAKDOWN_K,
    ]);
  });

  test("carries every field of the format it names, and the offset bound it was moved by", () => {
    // `format` is pinned above while the SHAPE under it was not, which is worse than having no
    // version string: both fields describing the offsets could be deleted from a published format
    // with every test green. `breakdownOffsetBound` is the only number telling a consumer how far
    // a bucket may be from the truth, and `breakdownNote` is the only disclosure that bucketed
    // rows are approximate at all. Dropping either republishes moved numbers as exact.
    const row = manifestRow(DAY, 1, null, null) as Record<string, unknown>;

    expect(Object.keys(row).sort()).toEqual([
      "breakdownFloor",
      "breakdownNote",
      "breakdownOffsetBound",
      "date",
      "format",
      "incomplete",
      "license",
      "note",
      "revisedBecause",
      "revision",
    ]);
    expect(row.breakdownOffsetBound).toBe(PERTURB_BOUND);
    expect(String(row.breakdownNote)).toContain(String(PERTURB_BOUND));
  });

  test("names a reason only once there is a revision to explain", () => {
    // A first publication has nothing to excuse, and an operator's reason reaching revision 1
    // would describe a withdrawal that never happened.
    expect(
      (manifestRow(DAY, 1, "wrong", null) as { revisedBecause: unknown }).revisedBecause,
    ).toBeNull();
    expect((manifestRow(DAY, 2, "wrong", null) as { revisedBecause: unknown }).revisedBecause).toBe(
      "wrong",
    );
  });

  test("says when a day is short, so a lost day cannot read as a quiet one", () => {
    // Both are an object with no counter rows, and without this they are the same bytes. A
    // consumer averaging a data-loss event into a traffic trend is the mistake it prevents.
    const lost = manifestRow(DAY, 1, null, "abandoned after 5 attempts") as {
      incomplete: unknown;
    };
    expect(lost.incomplete).toBe("abandoned after 5 attempts");
    expect((manifestRow(DAY, 1, null, null) as { incomplete: unknown }).incomplete).toBeNull();
  });

  test("a withdrawal never launders an incomplete day into a complete one", () => {
    // A reissue narrows a day; it cannot recover rows the rollup lost. So the flag is carried from
    // what was published rather than looked up again, and it survives every later revision.
    const first = cc0LinesFrom(manifestRow(DAY, 1, null, "fell past the retention window"), {
      counters: [] as unknown as PublishedCounters,
      docoUniques: [],
      versionUniques: [],
      projectUniques: [],
      siteUniques: [],
      pango: [],
    });
    const second = stampManifest(first, DAY, 2, "operator asked");
    const third = stampManifest(second, DAY, 3, "operator asked again");

    for (const [revision, lines] of [
      [2, second],
      [3, third],
    ] as const) {
      const row = lines.find((line) => line.table === CC0_MANIFEST)?.row as {
        incomplete: unknown;
        revision: unknown;
      };
      expect(row.incomplete).toBe("fell past the retention window");
      expect(row.revision).toBe(revision);
    }
  });
});

describe("stampManifest", () => {
  test("replaces the manifest and leaves every other line untouched", () => {
    const rows = [manifest, counter(), docoUnique];
    const stamped = stampManifest(rows, DAY, 2, "withdrew a bucket");

    expect(stamped.slice(1)).toEqual(rows.slice(1));
    expect((stamped[0].row as { revision: number; revisedBecause: string }).revision).toBe(2);
    expect((stamped[0].row as { revisedBecause: string }).revisedBecause).toBe("withdrew a bucket");
  });

  test("finds the manifest by table, not by position", () => {
    // `cc0LinesFrom` puts it first today. Keying on index would restamp whatever happened to be
    // first if that ever changed, which writes a manifest row into a data table.
    const stamped = stampManifest([counter(), manifest], DAY, 2, "reason");

    expect(stamped[0].table).toBe(CC0_COUNTERS);
    expect((stamped[1].row as { revision: number }).revision).toBe(2);
  });
});

describe("publishedRevision", () => {
  const carrying = (revision: unknown): Cc0Line[] => [
    { table: CC0_MANIFEST, row: { date: DAY, revision } },
  ];

  test("reads the number the object carries", () => {
    expect(publishedRevision(carrying(4))).toBe(4);
    expect(publishedRevision(carrying(1_000_000_000_000_000))).toBe(1_000_000_000_000_000);
  });

  test("treats anything it cannot read as the first revision", () => {
    // The caller republishes at this plus one, so a value it cannot trust must not become the
    // basis of the next number a consumer sees.
    for (const bad of [0, -1, 1.5, NaN, Infinity, "2", null, undefined, {}]) {
      expect([bad, publishedRevision(carrying(bad))]).toEqual([bad, 1]);
    }
    expect(publishedRevision([counter()])).toBe(1);
  });

  test("refuses a revision that cannot be incremented", () => {
    // The caller ships this plus one, and MAX_SAFE_INTEGER + 1 is no longer a safe integer, so the
    // next read would refuse it and fall back to 1: the revision goes backwards, and it is the only
    // signal a consumer gets that the object moved. Refusing it here makes the next revision 2.
    expect(publishedRevision(carrying(Number.MAX_SAFE_INTEGER))).toBe(1);
    expect(publishedRevision(carrying(Number.MAX_SAFE_INTEGER - 1))).toBe(
      Number.MAX_SAFE_INTEGER - 1,
    );
  });
});
