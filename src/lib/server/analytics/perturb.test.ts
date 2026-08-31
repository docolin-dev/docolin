import { describe, expect, test } from "bun:test";
import {
  perturbBreakdowns,
  perturbCounterRows,
  perturbFingerprint,
  perturbKey,
  perturbOffsets,
  perturbed,
} from "./perturb";
import { BREAKDOWN_K, PERTURB_BOUND } from "$lib/analytics/subject-stats";
import {
  cc0LinesFrom,
  manifestRow,
  refilterCc0,
  type PublishedCounters,
} from "$lib/analytics/cc0-lines";

const SECRET = "test-perturbation-secret";

interface Cc0Row {
  subject_type: string;
  subject_id: string;
  day: string;
  metric: string;
  bucket: string;
  n: string;
}

describe("perturbOffsets", () => {
  test("never moves a count downward, so a published bucket cannot fall under the floor", async () => {
    // The whole reason the offset is one-sided. Every published bucket has already cleared 25, so
    // an upward-only offset keeps it there. A downward one is withdrawn by the next reissue, which
    // re-applies the floor to what was published, and a fixed ladder is whole-or-nothing, so one
    // such bucket deletes its entire band set.
    const keys = Array.from({ length: 400 }, (_, i) =>
      perturbKey("doco", `doco-${String(i)}`, "scroll_depth.bucket", "0-25", ""),
    );
    const offsets = await perturbOffsets(SECRET, keys);

    expect(offsets.size).toBe(400);
    for (const offset of offsets.values()) {
      expect(Number.isInteger(offset)).toBe(true);
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThanOrEqual(PERTURB_BOUND);
    }
  });

  test("uses the whole range, so the offset cannot be averaged away", async () => {
    // A draw clustered at one end, or narrower than the bound the manifest publishes, would let an
    // observer subtract the mean off and be closer than the stated uncertainty.
    const keys = Array.from({ length: 400 }, (_, i) =>
      perturbKey("doco", `doco-${String(i)}`, "referrer.host", "news.example", ""),
    );
    const drawn = [...(await perturbOffsets(SECRET, keys)).values()];

    expect(Math.min(...drawn)).toBe(0);
    expect(Math.max(...drawn)).toBe(PERTURB_BOUND);
    expect(new Set(drawn).size).toBe(PERTURB_BOUND + 1);
  });

  test("is stable for one key, so a reissue republishes the number it published", async () => {
    // A day is corrected by re-applying the rules to the object. If the offset moved between runs
    // every published bucket would change on every reissue, and the revision would say a rule had
    // withdrawn something when nothing had.
    const key = perturbKey("doco", "doco-1", "read_time.bucket", "3-10m", "2026-07-09");
    const first = await perturbOffsets(SECRET, [key]);
    const second = await perturbOffsets(SECRET, [key]);

    expect(second.get(key)).toBe(first.get(key));
  });

  test("every part of the key changes the draw, not just the key", async () => {
    // The offset is only useful while learning one does not give away the rest. An attacker can
    // own all the traffic behind a bucket of their own doco and read that offset off directly; if
    // the draw ignored any part of the key, that one observation would unmask other subjects.
    //
    // Asserting the KEYS differ would be circular, since the map is keyed by them: it passes even
    // if the HMAC reads only the first four bytes. This varies one part at a time over 40 values
    // and asserts the DRAWS move, which such an HMAC cannot do.
    const base = ["doco", "doco-1", "read_time.bucket", "3-10m", "2026-07-09"] as const;
    const vary = async (part: number): Promise<number> => {
      const keys = Array.from({ length: 40 }, (_, i) => {
        const parts: [string, string, string, string, string] = [...base];
        parts[part] = `${parts[part]}-${String(i)}`;
        return perturbKey(...parts);
      });
      return new Set((await perturbOffsets(SECRET, keys)).values()).size;
    };

    for (const part of [0, 1, 2, 3, 4]) expect(await vary(part)).toBeGreaterThan(1);
  });

  test("a different secret draws different offsets", async () => {
    // If the draw ignored the secret, anyone could recompute every offset from the published
    // figures and subtract it, which is the whole mechanism gone.
    const keys = Array.from({ length: 60 }, (_, i) =>
      perturbKey("doco", `doco-${String(i)}`, "scroll_depth.bucket", "0-25", ""),
    );
    const mine = await perturbOffsets(SECRET, keys);
    const theirs = await perturbOffsets("a-different-secret", keys);

    const differing = keys.filter((key) => mine.get(key) !== theirs.get(key));
    expect(differing.length).toBeGreaterThan(keys.length / 2);
  });
});

describe("perturbBreakdowns", () => {
  const dist = (
    total: number,
    rows: { bucket: string; n: number }[],
  ): { total: number; rows: { bucket: string; n: number }[] } => ({ total, rows });

  test("keeps the total equal to what it publishes, so the drawn gap is never the offsets", async () => {
    // The renderer derives the unnamed gap as `total - sum(rows)`. A true total left beside moved
    // rows would draw the offsets as if they were withheld traffic, and rows moved upward past the
    // total would draw a negative gap.
    const out = await perturbBreakdowns(SECRET, "doco", "doco-1", {
      "scroll_depth.bucket": dist(400, [
        { bucket: "0-25", n: 200 },
        { bucket: "25-50", n: 120 },
        { bucket: "50-75", n: 80 },
      ]),
    });

    const published = out["scroll_depth.bucket"];
    expect(published).toBeDefined();
    const summed = published?.rows.reduce((sum, row) => sum + row.n, 0) ?? 0;
    expect(published?.total).toBe(summed);
  });

  test("a gap that was drawn stays drawn, and is itself moved", async () => {
    // 400 total against 300 published is a 100 gap, well over the floor, so it is a published
    // figure in its own right. Publishing it untouched beside moved rows would let it be
    // subtracted back to the true total.
    //
    // Asserted across subjects rather than on one: any single gap can legitimately draw an offset
    // of zero, so "this gap moved" would flake once in every twenty-five fixtures. "Not every gap
    // is exactly 100" is the property, and it is what a missing offset on the gap would break.
    const gaps: number[] = [];
    for (let i = 0; i < 30; i++) {
      const out = await perturbBreakdowns(SECRET, "doco", `doco-${String(i)}`, {
        "referrer.host": dist(400, [
          { bucket: "news.example", n: 200 },
          { bucket: "forum.example", n: 100 },
        ]),
      });
      const published = out["referrer.host"];
      const summed = published?.rows.reduce((sum, row) => sum + row.n, 0) ?? 0;
      gaps.push((published?.total ?? 0) - summed);
    }

    for (const gap of gaps) {
      expect(gap).toBeGreaterThan(0);
      expect(Math.abs(gap - 100)).toBeLessThanOrEqual(PERTURB_BOUND);
    }
    expect(gaps.some((gap) => gap !== 100)).toBe(true);
  });

  test("a gap below the floor stays closed", async () => {
    // `buildBreakdowns` already shrank the total to the rows for this case, because a small gap
    // over a fixed ladder names the missing bucket by subtraction. Reopening it here would undo
    // that.
    //
    // The gap here is 20: below the floor, and large enough that the assertion is about the gate
    // rather than about arithmetic. Written first with a total of 300 against rows of 300, the
    // gap was ZERO, so the test asserted `total === sum(rows)` for a distribution that had no gap
    // to close and passed against any gate at all.
    const out = await perturbBreakdowns(SECRET, "doco", "doco-1", {
      "read_time.bucket": dist(320, [
        { bucket: "3-10m", n: 200 },
        { bucket: "10-30m", n: 100 },
      ]),
    });

    const published = out["read_time.bucket"];
    const summed = published?.rows.reduce((sum, row) => sum + row.n, 0) ?? 0;
    expect(published?.total).toBe(summed);
  });

  test("moves every bucket, and by different amounts", async () => {
    // One offset shared across a metric's buckets would cancel out of every ratio between them,
    // which is most of what a distribution says.
    const rows = Array.from({ length: 12 }, (_, i) => ({ bucket: `host-${String(i)}`, n: 100 }));
    const out = await perturbBreakdowns(SECRET, "doco", "doco-1", {
      "referrer.host": dist(1200, rows),
    });

    const published = out["referrer.host"]?.rows.map((row) => row.n) ?? [];
    expect(published).toHaveLength(12);
    expect(new Set(published).size).toBeGreaterThan(1);
    for (const n of published) expect(Math.abs(n - 100)).toBeLessThanOrEqual(PERTURB_BOUND);
  });

  test("a version split is left exact, because the export drops one that does not add up", async () => {
    // Verified against the export: buckets summing to their parent publish, and the same buckets
    // moved publish nothing at all. Moving them would put a split out once and then withdraw it
    // whole on the first reissue, which re-filters what was already published.
    const rows = [
      { bucket: "version-1", n: 40 },
      { bucket: "version-2", n: 60 },
    ];
    const siblings = Array.from({ length: 12 }, (_, i) => ({
      bucket: `host-${String(i)}.example`,
      n: 100,
    }));
    const out = await perturbBreakdowns(SECRET, "doco", "doco-1", {
      "read.version": dist(100, rows),
      "referrer.host": dist(1200, siblings),
    });

    expect(out["read.version"]?.rows).toEqual(rows);
    expect(out["read.version"]?.total).toBe(100);
    // Siblings in the same call still move, so this is an exemption and not a dead code path.
    // Twelve of them rather than one: any single bucket can legitimately draw an offset of zero.
    expect(out["referrer.host"]?.rows.some((row) => row.n !== 100)).toBe(true);
  });

  test("two subjects with identical traffic do not publish identical numbers", async () => {
    // Otherwise a doco's true figures are read off any other doco whose real numbers are known.
    const one = await perturbBreakdowns(SECRET, "doco", "doco-1", {
      "referrer.host": dist(300, [{ bucket: "news.example", n: 300 }]),
    });
    const two = await perturbBreakdowns(SECRET, "doco", "doco-2", {
      "referrer.host": dist(300, [{ bucket: "news.example", n: 300 }]),
    });

    expect(one["referrer.host"]?.rows[0]?.n).not.toBe(two["referrer.host"]?.rows[0]?.n);
  });
});

describe("perturbCounterRows", () => {
  /** No project here publishes a single doco, so no subject is rewritten. */
  const NO_ALIAS: ReadonlyMap<string, string> = new Map();
  const row = (o: Partial<Cc0Row>): Cc0Row => ({
    subject_type: "doco",
    subject_id: "doco-1",
    day: "2026-07-09",
    metric: "scroll_depth.bucket",
    bucket: "0-25",
    n: "100",
    ...o,
  });

  test("leaves each metric's own total exact", async () => {
    // A bucketless row says how much a metric saw and names nobody, and `read` among them is the
    // figure the whole page is built on. Moving it would put a different read count in the open
    // data than on the page.
    const rows = [row({ metric: "read", bucket: "", n: "400" }), row({ n: "250" })];
    const out = await perturbCounterRows(SECRET, rows, NO_ALIAS);

    expect(out[0]?.n).toBe("400");
  });

  test("moves bucketed rows, and a different day draws a different offset", async () => {
    // The day is in the key so one day's figures cannot be read off another's. Compared across
    // thirty days rather than two, since any single pair can draw the same offset by chance.
    const days = Array.from({ length: 30 }, (_, i) => `2026-07-${String(i + 1).padStart(2, "0")}`);
    const out = await perturbCounterRows(
      SECRET,
      days.map((day) => row({ day })),
      NO_ALIAS,
    );

    expect(new Set(out.map((r) => r.n)).size).toBeGreaterThan(1);
    for (const r of out) expect(Math.abs(Number(r.n) - 100)).toBeLessThanOrEqual(PERTURB_BOUND);
  });

  test("leaves a version split exact, exactly as the page does", async () => {
    // The two surfaces have to agree here: the export drops a split whose buckets do not sum to
    // their parent, so a moved split would be published once and withdrawn on the first reissue.
    const rows = [
      row({ metric: "read", bucket: "", n: "100" }),
      row({ metric: "read.version", bucket: "version-1", n: "40" }),
      row({ metric: "read.version", bucket: "version-2", n: "60" }),
    ];
    const out = await perturbCounterRows(SECRET, rows, NO_ALIAS);

    expect(out.map((r) => r.n)).toEqual(["100", "40", "60"]);
  });

  test("a published day survives an innocent reissue whole", async () => {
    // The property the whole export design rests on, against the one input that broke it: bands
    // sitting ON the floor. A reissue re-filters what was PUBLISHED, so it re-applies the row floor
    // to counts that have already been moved. While offsets could be negative, four bands of
    // 25/26/27/28 published as 18/24/24/20 and the reissue withdrew every one of them, taking the
    // whole ladder because a fixed vocabulary is published whole or not at all.
    const r = (o: Partial<Cc0Row>): Cc0Row => row({ metric: "read", bucket: "", n: "1000", ...o });
    const band = (b: string, n: number): Cc0Row =>
      r({ metric: "scroll_depth.bucket", bucket: b, n: String(n) });
    const published = await perturbCounterRows(
      SECRET,
      [
        r({}),
        r({ metric: "scroll_depth", n: "106" }),
        band("0-25", BREAKDOWN_K),
        band("25-50", BREAKDOWN_K + 1),
        band("50-75", BREAKDOWN_K + 2),
        band("75-100", BREAKDOWN_K + 3),
      ],
      NO_ALIAS,
    );

    for (const kept of published) expect(Number(kept.n)).toBeGreaterThanOrEqual(BREAKDOWN_K);

    const lines = cc0LinesFrom(manifestRow("2026-07-09", 1, null, null), {
      // The pure `perturbCounterRows` is under test here; the brand is applied by its environment
      // wrapper, which reads the secret and cannot be imported by a test.
      counters: published as PublishedCounters,
      docoUniques: [
        { doco_id: "doco-1", day: "2026-07-09", sketch_version: 1, cardinality: 60 },
      ] as never,
      versionUniques: [],
      projectUniques: [],
      siteUniques: [],
      pango: [],
    });
    const reissued = refilterCc0(lines).filter((line) => line.table === "analytics_counters");

    expect(reissued).toHaveLength(published.length);
  });

  test("gives a one-doco project and its doco the same offset, not two samples", async () => {
    // Every observation is counted against the doco AND its project with the same number, so a
    // project publishing one doco republishes that doco's figures. Keyed separately they drew
    // independent offsets, and both ship in this one object: intersecting the two candidate sets
    // left 16.25 of 25. Aliased onto the doco they publish identically, so the pair says nothing
    // the doco alone did not.
    const band = (subject: Partial<Cc0Row>, n: number): Cc0Row =>
      row({ ...subject, metric: "scroll_depth.bucket", bucket: "0-25", n: String(n) });
    const alias = new Map([["project-1", "doco-1"]]);
    // Over thirty days, because on any one day the unaliased project can draw the doco's offset by
    // chance: asserting a difference from a single draw is a coin flip with 25 faces.
    const days = Array.from({ length: 30 }, (_, i) => `2026-07-${String(i + 1).padStart(2, "0")}`);
    let severalEverDiffered = false;
    for (const day of days) {
      const [doco, sole, several] = await perturbCounterRows(
        SECRET,
        [
          band({ subject_type: "doco", subject_id: "doco-1", day }, 61),
          band({ subject_type: "project", subject_id: "project-1", day }, 61),
          // A project with several docos is a sum over them, so it stays its own subject.
          band({ subject_type: "project", subject_id: "project-2", day }, 61),
        ],
        alias,
      );
      // The whole point, and it must hold on every single day, not on average.
      expect(sole.n).toBe(doco.n);
      // Still moved, or the pair would agree only because neither was touched.
      expect(Number(doco.n) - 61).toBeGreaterThanOrEqual(0);
      expect(Number(doco.n) - 61).toBeLessThanOrEqual(PERTURB_BOUND);
      if (several.n !== doco.n) severalEverDiffered = true;
    }
    expect(severalEverDiffered).toBe(true);
  });

  test("leaves a metric's own total exact even where its buckets moved", async () => {
    // Five events carry TWO moved dimensions, so a parent has more than one ladder under it. The
    // fixture gives `page_request` both, because one ladder each is the shape that hid three
    // separate defects behind a green suite.
    const r = (o: Partial<Cc0Row>): Cc0Row =>
      row({ metric: "page_request", bucket: "", n: "1000", ...o });
    const published = await perturbCounterRows(
      SECRET,
      [
        r({}),
        r({ metric: "page_request.ua_class", bucket: "browser", n: "900" }),
        r({ metric: "page_request.ua_class", bucket: "crawler", n: "100" }),
        r({ metric: "page_request.bot_family", bucket: "gptbot", n: "60" }),
        r({ metric: "page_request.bot_family", bucket: "other", n: "40" }),
      ],
      NO_ALIAS,
    );

    expect(published.find((x) => x.metric === "page_request" && x.bucket === "")?.n).toBe("1000");
    // The buckets themselves still move, so this is not a dead code path.
    const buckets = published.filter((x) => x.bucket.length > 0);
    expect(buckets.some((x) => x.n !== "900" && x.n !== "100")).toBe(true);
  });

  test("carries a count past 2^53 without rounding it", async () => {
    // `n` is text for exactly this reason. Adding the offset through Number would undo it.
    //
    // Pinned to the exact expected value, not to a tolerance: 9007199254740993 rounds to
    // ...992 as a double, which is one off, and a tolerance of twelve swallows that happily. This
    // test passed against a Number implementation until it was written this way.
    const n = "9007199254740993";
    const key = perturbKey("doco", "doco-1", "scroll_depth.bucket", "0-25", "2026-07-09");
    const offset = (await perturbOffsets(SECRET, [key])).get(key) ?? 0;
    const out = await perturbCounterRows(SECRET, [row({ n })], NO_ALIAS);

    expect(out[0]?.n).toBe((BigInt(n) + BigInt(offset)).toString());
  });
});

describe("perturbFingerprint", () => {
  test("is stable for one secret and different for another", async () => {
    // The only way a changed secret can be noticed. It is never rotated and cannot be read back
    // out of Cloudflare, so a redeploy that set it to something else looks exactly like one that
    // set it correctly, while every all-time figure silently restates.
    const mine = await perturbFingerprint(SECRET);

    expect(await perturbFingerprint(SECRET)).toBe(mine);
    expect(await perturbFingerprint(`${SECRET}x`)).not.toBe(mine);
  });

  test("is short and legible for every secret, not just the one in this file", async () => {
    // Across many secrets, because one is a coin flip. Dropping `padStart(2, "0")` makes the hex
    // ambiguous, so two secrets can share a fingerprint and the "changed" alarm never fires -- the
    // single failure this whole mechanism exists to catch. Measured over 200 secrets, 122 still
    // render 16 characters unpadded, and the fixture that used to be the only case was one of them.
    for (let i = 0; i < 24; i++) {
      expect(await perturbFingerprint(`${SECRET}-${String(i)}`)).toMatch(/^[0-9a-f]{16}$/);
    }
  });
});

describe("perturbed", () => {
  test("applies the offset, and only ever upward", () => {
    // No clamp, because there is nothing to clamp: offsets are drawn from [0, PERTURB_BOUND], so a
    // published count is always at least its true one. A downward offset would put a bucket back
    // under the floor the export re-applies on reissue.
    expect(perturbed(100, 7)).toBe(107);
    expect(perturbed(100, 0)).toBe(100);
    expect(perturbed(25, PERTURB_BOUND)).toBe(25 + PERTURB_BOUND);
  });

  test("a missing offset leaves the count alone", () => {
    // Only reachable if a caller perturbs a row it did not draw a key for. Publishing the true
    // count is the safe direction: it is what today's code already publishes.
    expect(perturbed(42, undefined)).toBe(42);
  });
});
