import { describe, expect, test } from "bun:test";
import {
  boundBucketValue,
  hostOf,
  kindBucket,
  KIND_BUCKET_ALL,
  KIND_BUCKET_OTHER,
  MAX_BUCKET_CHARS,
  rankBucket,
  readTimeBucket,
  REFERRER_MIN_DAYS,
  searchEvents,
  SEARCH_IMPRESSION_LIMIT,
  withCheckedHost,
  scrollBucket,
} from "./buckets";

describe("scrollBucket", () => {
  test("boundaries belong to the higher bucket", () => {
    expect(scrollBucket(0.25)).toBe("25-50");
    expect(scrollBucket(0.5)).toBe("50-75");
    expect(scrollBucket(0.75)).toBe("75-100");
  });

  test("buckets the interior", () => {
    expect(scrollBucket(0)).toBe("0-25");
    expect(scrollBucket(0.2499)).toBe("0-25");
    expect(scrollBucket(0.6)).toBe("50-75");
    expect(scrollBucket(1)).toBe("75-100");
  });

  test("clamps hostile input rather than throwing, since the write path is public", () => {
    expect(scrollBucket(-5)).toBe("0-25");
    expect(scrollBucket(1000)).toBe("75-100");
    expect(scrollBucket(Number.NaN)).toBe("0-25");
    expect(scrollBucket(Number.POSITIVE_INFINITY)).toBe("75-100");
    expect(scrollBucket(Number.NEGATIVE_INFINITY)).toBe("0-25");
  });
});

describe("readTimeBucket", () => {
  test("the first boundary matches trackDwell's 20s read threshold", () => {
    expect(readTimeBucket(19_999)).toBe("<20s");
    expect(readTimeBucket(20_000)).toBe("20-60s");
  });

  test("buckets the rest", () => {
    expect(readTimeBucket(59_999)).toBe("20-60s");
    expect(readTimeBucket(60_000)).toBe("1-3m");
    expect(readTimeBucket(179_999)).toBe("1-3m");
    expect(readTimeBucket(180_000)).toBe("3-10m");
    expect(readTimeBucket(599_999)).toBe("3-10m");
    expect(readTimeBucket(600_000)).toBe("10-30m");
  });

  test("separates a long working session from a ten-minute read", () => {
    expect(readTimeBucket(1_799_999)).toBe("10-30m");
    expect(readTimeBucket(1_800_000)).toBe("30-60m");
    expect(readTimeBucket(3_599_999)).toBe("30-60m");
    expect(readTimeBucket(3_600_000)).toBe(">1h");
  });

  test("clamps hostile input", () => {
    expect(readTimeBucket(-1)).toBe("<20s");
    expect(readTimeBucket(Number.NaN)).toBe("<20s");
    // An infinity must clamp to the top bucket, not fall back to the bottom one.
    expect(readTimeBucket(Number.POSITIVE_INFINITY)).toBe(">1h");
    expect(readTimeBucket(Number.NEGATIVE_INFINITY)).toBe("<20s");
  });
});

describe("rankBucket", () => {
  test("keeps the first five positions exact and collapses the tail", () => {
    expect(rankBucket(0)).toBe("1");
    expect(rankBucket(4)).toBe("5");
    expect(rankBucket(5)).toBe("6-10");
    // 6 and 7 are the ranks that expose a drift in SEARCH_IMPRESSION_LIMIT: the exact positions
    // are read out of RANK_BUCKETS by index, so a larger limit walks off the single positions and
    // starts returning "11-20" and "21+" for results on the first page.
    expect(rankBucket(6)).toBe("6-10");
    expect(rankBucket(7)).toBe("6-10");
    expect(rankBucket(9)).toBe("6-10");
    expect(rankBucket(10)).toBe("11-20");
    expect(rankBucket(19)).toBe("11-20");
    expect(rankBucket(20)).toBe("21+");
  });

  test("counts five results as shown, and no more", () => {
    // The number decides how many impressions one settled search reports, so raising it inflates
    // every doco's impression figure permanently, and lowering it undercounts.
    expect(SEARCH_IMPRESSION_LIMIT).toBe(5);
    const events = searchEvents("search", "os/linux", ["a", "b", "c", "d", "e", "f", "g"]);
    expect(events.filter((event) => event.event === "search_impression")).toHaveLength(5);
    expect(events[0]?.event).toBe("search_run");
  });

  test("a search that found nothing reports a zero, not an impression", () => {
    const events = searchEvents("search", "os/linux", []);
    expect(events.map((event) => event.event)).toEqual(["search_run", "search_zero"]);
  });

  test("rejects nonsense", () => {
    expect(rankBucket(-1)).toBe("unknown");
    expect(rankBucket(1.5)).toBe("unknown");
    expect(rankBucket(Number.NaN)).toBe("unknown");
  });
});

describe("kindBucket", () => {
  test("keeps a real kind path and refuses anything else", () => {
    expect(kindBucket("os/linux/firewall")).toBe("os/linux/firewall");
    expect(kindBucket("OS/Linux")).toBe("os/linux");
    expect(kindBucket(undefined)).toBe(KIND_BUCKET_ALL);
    expect(kindBucket("  ")).toBe(KIND_BUCKET_ALL);
    // A typed phrase must never survive to become a public bucket.
    expect(kindBucket("fix nvidia 550 black screen")).toBe(KIND_BUCKET_OTHER);
    expect(kindBucket("os//linux")).toBe(KIND_BUCKET_OTHER);
    expect(kindBucket("a/b/c/d/e/f/g")).toBe(KIND_BUCKET_OTHER);
    expect(kindBucket("x".repeat(65))).toBe(KIND_BUCKET_OTHER);
    // The sentinels are uppercase, so a real kind named "all" cannot be mistaken for one.
    expect(kindBucket("all")).toBe("all");
    expect(kindBucket("all")).not.toBe(KIND_BUCKET_ALL);
  });

  test("keeps the hyphen, which every real kind path contains", () => {
    // The canonical examples in AGENTS.md and the schema are all hyphenated, so dropping the
    // hyphen from the character class turns EVERY kind path into the OTHER sentinel: the whole
    // kind dimension collapses to one row, on the page and in every export written meanwhile.
    // Every other fixture here is hyphen-free, so nothing else notices.
    expect(kindBucket("hardware/gpu/nvidia/driver-install")).toBe(
      "hardware/gpu/nvidia/driver-install",
    );
    expect(kindBucket("data/postgres/replication/setup")).toBe("data/postgres/replication/setup");
  });

  test("admits a path at the limits, not just one past them", () => {
    // The bounds themselves were free: only 7 segments and 65 characters were tested, so
    // shrinking either constant would have silently deleted real kind paths from the analytics.
    expect(kindBucket("a/b/c/d/e/f")).toBe("a/b/c/d/e/f");
    expect(kindBucket("x".repeat(64))).toBe("x".repeat(64));
  });
});

describe("boundBucketValue", () => {
  test("trims and cuts to the shared bound", () => {
    expect(boundBucketValue("  Linux  ")).toBe("Linux");
    expect(boundBucketValue("L".repeat(90))).toBe("L".repeat(MAX_BUCKET_CHARS));
  });

  test("never yields a lone surrogate", () => {
    // Postgres refuses one in jsonb, and the rollup writes a whole day through one
    // jsonb_to_recordset, so one such bucket would fail that day's insert on every retry.
    // Cutting mid-pair is one way in; a \uD83D JSON escape in a beacon body is the other.
    const cut = boundBucketValue("L".repeat(79) + "🐧tail");
    expect(cut.isWellFormed()).toBe(true);
    expect(cut.endsWith("🐧")).toBe(true);

    expect(boundBucketValue(JSON.parse('"\\ud83d"') as string).isWellFormed()).toBe(true);
  });
});

describe("hostOf", () => {
  test("keeps the host and discards the path, query and fragment", () => {
    expect(hostOf("https://wiki.archlinux.org/title/Nvidia?x=1#frag")).toBe("wiki.archlinux.org");
    expect(hostOf("http://Example.COM/a/b")).toBe("example.com");
  });

  test("drops the port and the credentials", () => {
    expect(hostOf("https://example.com:8443/x")).toBe("example.com");
    expect(hostOf("https://user:pw@example.com/x")).toBe("example.com");
  });

  test("refuses anything that is not http(s)", () => {
    expect(hostOf("javascript:alert(1)")).toBe("");
    expect(hostOf("data:text/html,hi")).toBe("");
    expect(hostOf("file:///etc/passwd")).toBe("");
  });

  test("refuses garbage instead of throwing", () => {
    expect(hostOf("")).toBe("");
    expect(hostOf("not a url")).toBe("");
    expect(hostOf("/relative/path")).toBe("");
  });

  test("takes a host only from http and https", () => {
    // Without the protocol check the URL parser happily yields a hostname for these, and an
    // extension id or an app package name would be stored and published as a referrer host:
    // fingerprinting-grade data, in a product whose promise is that it does not fingerprint, and
    // published to everyone who fetches that day before anyone thinks to withdraw it.
    expect(hostOf("chrome-extension://abcdefghijklmnopabcdefghijklmnop/page.html")).toBe("");
    expect(hostOf("moz-extension://deadbeef-1234/page.html")).toBe("");
    expect(hostOf("android-app://com.example.app")).toBe("");
    expect(hostOf("ftp://internal.example.com/x")).toBe("");
    expect(hostOf("https://example.com/x")).toBe("example.com");
  });

  test("drops a host no DNS name could be, rather than cutting it", () => {
    // The URL parser enforces no length limit. Cutting would publish a host that does not exist,
    // and two crafted referrers would share one bucket and be reported as a single site.
    const longest = "a".repeat(249) + ".com";
    expect(hostOf(`https://${longest}/x`)).toBe(longest);
    expect(hostOf(`https://${"a".repeat(250)}.com/x`)).toBe("");
  });
});

describe("naming a referrer host", () => {
  // Literal day counts, not values derived from REFERRER_MIN_DAYS. Building the fixture from the
  // constant pins the comparison and leaves the number free, and here the number IS the rule: at
  // one day a single burst of forged Referer headers earns a public name.
  const days = new Map([
    ["news.ycombinator.com", 3],
    ["one-burst.example", 1],
  ]);
  const seen = (row: { bucket: string }): number => days.get(row.bucket) ?? 0;

  test("a host earns its name on the third separate day, not the second", () => {
    // The value, not just the direction. At site scope this number is the ENTIRE cost of putting a
    // string of your choosing on a public stats page and into an export, because that subject's
    // reader floor is paid by everyone else's traffic. Halving it is a real weakening that
    // `toBeGreaterThan(1)` would wave through.
    expect(REFERRER_MIN_DAYS).toBe(3);
  });

  test("names a host that keeps sending readers and hides one that does not", () => {
    // A Referer is whatever the client typed, so unlike a kind path or a tab label there is
    // nothing to check it against. Time is the check: a real link keeps sending readers over
    // days, a forged host is one burst of requests.
    const rows = [
      { metric: "referrer.host", bucket: "news.ycombinator.com" },
      { metric: "referrer.host", bucket: "one-burst.example" },
      { metric: "referrer.host", bucket: "never-seen.example" },
    ];

    expect(withCheckedHost(rows, seen)).toEqual([
      { metric: "referrer.host", bucket: "news.ycombinator.com" },
      { metric: "referrer.host", bucket: KIND_BUCKET_OTHER },
      { metric: "referrer.host", bucket: KIND_BUCKET_OTHER },
    ]);
  });

  test("leaves every other metric alone", () => {
    const rows = [
      { metric: "scroll_depth.bucket", bucket: "75-100" },
      { metric: "page_geo.country", bucket: "DE" },
    ];

    expect(withCheckedHost(rows, seen)).toEqual(rows);
  });
});
