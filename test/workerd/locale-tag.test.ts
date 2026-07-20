import { describe, expect, it } from "vitest";
import { canonicalLocaleTag } from "../../src/lib/locale-tag";
import { boundBucketValue, hostOf, localeBucket } from "../../src/lib/analytics/buckets";

// These run inside workerd. Every assertion here is about behaviour that comes from the runtime,
// not from our code, so passing under `bun test` proves nothing about production.

describe("canonicalLocaleTag on workerd", () => {
  it("keeps a language whose display name this runtime does not carry", () => {
    // The bug this file exists for. workerd's ICU ships roughly a third of the language display
    // names Bun's does, so a check built on Intl.DisplayNames refused all of these in production
    // while passing in tests, failing the sync of any doco written in them.
    for (const tag of ["bo", "gsw", "se", "sat", "vec", "nan", "hak", "wuu", "mnw", "hyw"]) {
      expect(canonicalLocaleTag(tag)).toBe(tag);
    }
  });

  it("keeps script, region and the macro-regions", () => {
    expect(canonicalLocaleTag("zh-Hans-CN")).toBe("zh-Hans-CN");
    expect(canonicalLocaleTag("zh-Hant")).toBe("zh-Hant");
    // A UN macro-region, absent from this runtime's region display names.
    expect(canonicalLocaleTag("en-001")).toBe("en-001");
  });

  it("refuses a well-formed tag that names no language", () => {
    // BCP-47 allows a 5-to-8 letter primary subtag, so these parse cleanly.
    for (const tag of ["buycrypt-Free-419", "hackthis-Scam-001", "zzzzzz", "qqq"]) {
      expect(canonicalLocaleTag(tag)).toBe("");
    }
    // Registered, but none names a language a reader reads. `und` expands to en-Latn-US, so it
    // needs its own guard rather than falling out of the expansion check.
    for (const tag of ["und", "root", "mul", "zxx", "mis"]) {
      expect(canonicalLocaleTag(tag)).toBe("");
    }
  });

  it("agrees with the value the sync stores", () => {
    // The frontmatter validator and this bucket share one function, so a doco synced by the app
    // Worker and a beacon read by the edge Worker cannot disagree about the same language.
    expect(localeBucket("EN-us")).toBe("en-US");
    expect(localeBucket("pt-br")).toBe("pt-BR");
    expect(localeBucket("ca-ES-valencia")).toBe("ca-ES");
  });
});

describe("bucket bounds on workerd", () => {
  it("never yields a lone surrogate", () => {
    // Postgres refuses one as jsonb and the rollup writes a whole day in one statement, so a
    // single bad bucket fails that day's insert on every retry. `toWellFormed` is a recent
    // method: this asserts the runtime that ships actually has it.
    const cut = boundBucketValue("L".repeat(79) + "🐧tail");
    expect(cut.isWellFormed()).toBe(true);
    expect(cut.endsWith("🐧")).toBe(true);
    expect(boundBucketValue(JSON.parse('"\\ud83d"') as string).isWellFormed()).toBe(true);
  });

  it("drops a host no DNS name could be", () => {
    const longest = "a".repeat(249) + ".com";
    expect(hostOf(`https://${longest}/x`)).toBe(longest);
    expect(hostOf(`https://${"a".repeat(250)}.com/x`)).toBe("");
  });
});
