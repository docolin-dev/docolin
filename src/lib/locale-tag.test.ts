import { describe, expect, test } from "bun:test";
import { canonicalLocaleTag } from "./locale-tag";

describe("canonicalLocaleTag", () => {
  test("keeps any well-formed tag, canonicalized", () => {
    // A doco's content language is an open set, so this must not be a list docolin curates:
    // gating on membership would stop counting every doco not written in en, de or fr.
    expect(canonicalLocaleTag("de")).toBe("de");
    expect(canonicalLocaleTag("es")).toBe("es");
    expect(canonicalLocaleTag("pt-br")).toBe("pt-BR");
    expect(canonicalLocaleTag("  EN-us  ")).toBe("en-US");
  });

  test("refuses anything that is not a language tag", () => {
    expect(canonicalLocaleTag("BUY CRYPTO NOW")).toBe("");
    expect(canonicalLocaleTag("en_US")).toBe("");
    expect(canonicalLocaleTag("<script>")).toBe("");
    expect(canonicalLocaleTag(undefined)).toBe("");
  });

  test("keeps script and region, which name a language a reader can or cannot read", () => {
    expect(canonicalLocaleTag("zh-Hans-CN")).toBe("zh-Hans-CN");
    expect(canonicalLocaleTag("zh-Hant")).toBe("zh-Hant");
    expect(canonicalLocaleTag("de-CH")).toBe("de-CH");
    // A UN macro-region, and a real locale.
    expect(canonicalLocaleTag("en-001")).toBe("en-001");
  });

  test("keeps a language whose name the runtime may not know", () => {
    // Tibetan, Swiss German, Northern Sami and the rest are real languages and must survive on
    // every runtime, whatever its display-name coverage. See $lib/locale-tag.
    for (const tag of ["bo", "gsw", "se", "sat", "vec", "nan", "hak", "wuu", "mnw", "hyw"]) {
      expect(canonicalLocaleTag(tag)).toBe(tag);
    }
  });

  test("refuses a subtag that is not in the registry", () => {
    // BCP-47 allows a 5-to-8 letter primary language subtag, so these are all well-formed tags.
    // Shape alone cannot tell them from a real language; only the registry can.
    expect(canonicalLocaleTag("buycrypt-Free-419")).toBe("");
    expect(canonicalLocaleTag("hackthis-Scam-001")).toBe("");
    expect(canonicalLocaleTag("qqq")).toBe("");
    // These are well formed and registered, but none names a language a reader reads. `und` needs
    // its own guard: it is the one that expands anyway, to en-Latn-US.
    for (const tag of ["und", "root", "mul", "zxx", "mis"]) {
      expect(canonicalLocaleTag(tag)).toBe("");
    }
  });

  test("an unregistered script or region survives, which is the accepted residue", () => {
    // Only the language is checked against CLDR, because script and region lists differ per
    // runtime and checking them refused `en-001` in production only. What is left is a rigid
    // four-letter and two-letter shape, not a place to put a sentence.
    expect(canonicalLocaleTag("en-Scam-419")).toBe("en-Scam-419");
  });

  test("drops every part of a tag that can hold arbitrary text", () => {
    // Variants, `-u-` keywords and `-x-` private use all accept chained author-chosen subtags,
    // so prose could otherwise reach the search facet rail.
    expect(canonicalLocaleTag("en-buycrypt-nowfree")).toBe("en");
    expect(canonicalLocaleTag("en-x-buycrypt-nowatevi-lcomfree")).toBe("en");
    expect(canonicalLocaleTag("en-u-ca-gregory")).toBe("en");
    expect(
      canonicalLocaleTag("en-x-" + Array.from({ length: 90 }, () => "abcdefgh").join("-")),
    ).toBe("en");
    // A real variant is dropped too. That is the cost of a shape nothing can be smuggled through.
    expect(canonicalLocaleTag("ca-ES-valencia")).toBe("ca-ES");
  });
});
