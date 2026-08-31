import { describe, expect, test } from "bun:test";
import { countryName } from "./country-name";

describe("countryName", () => {
  test("names a region in the reader's locale", () => {
    expect(countryName("DE", "en")).toBe("Germany");
    expect(countryName("DE", "de")).toBe("Deutschland");
  });

  test("survives the codes Cloudflare reports for anonymised traffic", () => {
    // T1, A1 and A2 are Tor, anonymous proxies and satellite links. They arrive from cf.country,
    // are stored verbatim as page_geo buckets, and are not region codes, so Intl raises a
    // RangeError rather than returning null. Unchecked, one such bucket clearing the floor takes
    // down every surface that renders the country breakdown, the default map tab included.
    for (const code of ["T1", "A1", "A2"]) {
      expect(countryName(code, "en")).toBe(code);
    }
  });

  test("survives anything else a stored bucket could hold", () => {
    for (const code of ["", "X", "TOR", "de", "12", "A-1", "🐧🐧"]) {
      expect(() => countryName(code, "en")).not.toThrow();
    }
  });

  test("keeps a well-shaped code the runtime cannot name", () => {
    // A valid shape Intl does not recognise comes back as itself rather than as a null.
    expect(countryName("XX", "en")).toBe("XX");
  });

  test("accepts the three-digit macro-regions", () => {
    expect(countryName("419", "en")).toBe("Latin America");
  });
});
