import { describe, expect, it } from "bun:test";
import { lineIndexAt } from "./hovercard";

describe("lineIndexAt", () => {
  // A link wrapping from the end of one line to the start of the next.
  const lines = [
    { top: 100, bottom: 120 },
    { top: 128, bottom: 148 },
  ];

  it("picks the line under the pointer", () => {
    expect(lineIndexAt(lines, 110)).toBe(0);
    expect(lineIndexAt(lines, 140)).toBe(1);
  });

  it("falls back to the first line when the pointer is between lines", () => {
    expect(lineIndexAt(lines, 124)).toBe(0);
  });
});
