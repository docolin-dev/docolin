import { describe, expect, it } from "bun:test";
import { detectLadybirdVersion, isLadybirdBrowser } from "./platform";

describe("Ladybird browser detection", () => {
  it("extracts version from real Ladybird User-Agent strings", () => {
    expect(
      detectLadybirdVersion(
        "Mozilla/5.0 (X11; Linux x86_64) Ladybird/2026.47.7 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36",
      ),
    ).toBe("2026.47.7");

    expect(
      detectLadybirdVersion(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Ladybird/1.0 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36",
      ),
    ).toBe("1.0");

    expect(detectLadybirdVersion("Ladybird/dev")).toBe("dev");
    expect(isLadybirdBrowser("Mozilla/5.0 (X11; Linux x86_64) Ladybird/2026.47.7")).toBe(true);
  });

  it("ignores non-Ladybird browsers and non-boundary substrings", () => {
    expect(
      detectLadybirdVersion(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      ),
    ).toBeNull();
    expect(
      detectLadybirdVersion(
        "Mozilla/5.0 (X11; Linux x86_64; rv:138.0) Gecko/20100101 Firefox/138.0",
      ),
    ).toBeNull();
    expect(isLadybirdBrowser("NotLadybird/1.0")).toBe(false);
    expect(isLadybirdBrowser("")).toBe(false);
  });
});
