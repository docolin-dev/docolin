import { describe, expect, test } from "bun:test";
import { formatChangePercent, formatPercentOfTotal } from "./percent";

describe("formatPercentOfTotal", () => {
  test("an empty total reads as 0%, not NaN", () => {
    // Every breakdown renders before its data arrives and every withheld one has a zero total, so
    // this is a normal state rather than an edge: without the guard the share divides by zero and
    // the page prints "NaN%" beside a real label.
    expect(formatPercentOfTotal(0, 0, "en")).toBe("0%");
    expect(formatPercentOfTotal(5, 0, "en")).toBe("0%");
  });

  test("rounds to whole percent and never shows a sign", () => {
    expect(formatPercentOfTotal(1, 3, "en")).toBe("33%");
    expect(formatPercentOfTotal(1, 1, "en")).toBe("100%");
  });
});

describe("formatChangePercent", () => {
  test("signs a rise and a fall, and leaves zero unsigned", () => {
    // The sign is the whole message on a trend tile: "12%" beside last period's figure reads as a
    // share of it rather than a change from it.
    expect(formatChangePercent(0.12, "en")).toBe("+12%");
    expect(formatChangePercent(-0.12, "en")).toBe("-12%");
    expect(formatChangePercent(0, "en")).toBe("0%");
  });

  test("writes the percent sign the way the locale does", () => {
    // Why these format rather than returning a number: de puts a no-break space before the sign,
    // so a call site appending its own "%" would be wrong in every locale but en.
    expect(formatChangePercent(0.12, "de")).not.toBe("+12%");
    expect(formatChangePercent(0.12, "de")).toContain("12");
  });
});
