import { describe, expect, test } from "bun:test";
import {
  boundBucketValue,
  hostOf,
  kindBucket,
  KIND_BUCKET_ALL,
  KIND_BUCKET_OTHER,
  localeBucket,
  MAX_BUCKET_CHARS,
  rankBucket,
  readTimeBucket,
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
    expect(rankBucket(9)).toBe("6-10");
    expect(rankBucket(10)).toBe("11-20");
    expect(rankBucket(19)).toBe("11-20");
    expect(rankBucket(20)).toBe("21+");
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
});

describe("localeBucket", () => {
  test("keeps any well-formed tag, canonicalized", () => {
    // A doco's content language is an open set, so this must not be a list docolin curates:
    // gating on membership would stop counting every doco not written in en, de or fr.
    expect(localeBucket("de")).toBe("de");
    expect(localeBucket("es")).toBe("es");
    expect(localeBucket("pt-br")).toBe("pt-BR");
    expect(localeBucket("  EN-us  ")).toBe("en-US");
  });

  test("refuses anything that is not a language tag", () => {
    expect(localeBucket("BUY CRYPTO NOW")).toBe("");
    expect(localeBucket("en_US")).toBe("");
    expect(localeBucket("<script>")).toBe("");
    expect(localeBucket(undefined)).toBe("");
  });

  test("keeps script and region, which name a language a reader can or cannot read", () => {
    expect(localeBucket("zh-Hans-CN")).toBe("zh-Hans-CN");
    expect(localeBucket("zh-Hant")).toBe("zh-Hant");
    expect(localeBucket("de-CH")).toBe("de-CH");
    // A UN macro-region, which some runtimes' display-name data does not carry. Checking regions
    // against such a list would refuse this one only in production.
    expect(localeBucket("en-001")).toBe("en-001");
  });

  test("keeps a language whose name the runtime may not know", () => {
    // These are the ones a display-name check refused on the edge Worker while accepting them in
    // tests, which would have failed a Tibetan doco's sync in production only. The language is
    // checked by asking CLDR to expand it, which is data every runtime ships whole.
    for (const tag of ["bo", "gsw", "se", "sat", "vec", "nan", "hak", "wuu", "mnw", "hyw"]) {
      expect(localeBucket(tag)).toBe(tag);
    }
  });

  test("refuses a subtag that is not in the registry", () => {
    // BCP-47 allows a 5-to-8 letter primary language subtag, so these are all well-formed tags.
    // Shape alone cannot tell them from a real language; only the registry can.
    expect(localeBucket("buycrypt-Free-419")).toBe("");
    expect(localeBucket("hackthis-Scam-001")).toBe("");
    expect(localeBucket("qqq")).toBe("");
    // These are well formed and registered, but none names a language a reader reads. `und` needs
    // its own guard: it is the one that expands anyway, to en-Latn-US.
    for (const tag of ["und", "root", "mul", "zxx", "mis"]) {
      expect(localeBucket(tag)).toBe("");
    }
  });

  test("an unregistered script or region survives, which is the accepted residue", () => {
    // Only the language is checked against CLDR, because script and region lists differ per
    // runtime and checking them refused `en-001` in production only. What is left is a rigid
    // four-letter and two-letter shape, not a place to put a sentence.
    expect(localeBucket("en-Scam-419")).toBe("en-Scam-419");
  });

  test("drops every part of a tag that can hold arbitrary text", () => {
    // Variants, `-u-` keywords and `-x-` private use all accept chained caller-chosen subtags,
    // and this value arrives in a beacon body, so prose could otherwise reach a public bucket.
    expect(localeBucket("en-buycrypt-nowfree")).toBe("en");
    expect(localeBucket("en-x-buycrypt-nowatevi-lcomfree")).toBe("en");
    expect(localeBucket("en-u-ca-gregory")).toBe("en");
    expect(localeBucket("en-x-" + Array.from({ length: 90 }, () => "abcdefgh").join("-"))).toBe(
      "en",
    );
    // A real variant is dropped too. That is the cost of a shape nothing can be smuggled through.
    expect(localeBucket("ca-ES-valencia")).toBe("ca-ES");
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

  test("drops a host no DNS name could be, rather than cutting it", () => {
    // The URL parser enforces no length limit. Cutting would publish a host that does not exist,
    // and two crafted referrers would share one bucket and be reported as a single site.
    const longest = "a".repeat(249) + ".com";
    expect(hostOf(`https://${longest}/x`)).toBe(longest);
    expect(hostOf(`https://${"a".repeat(250)}.com/x`)).toBe("");
  });
});
