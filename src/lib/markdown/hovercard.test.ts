import { describe, expect, it } from "bun:test";
import { lineIndexAt } from "./hovercard";

describe("lineIndexAt", () => {
  // A link wrapping from the end of one line to the start of the next.
  const lines = [
    { top: 100.4, bottom: 120.4 },
    { top: 128.4, bottom: 148.4 },
  ];

  it("picks the line under the pointer", () => {
    expect(lineIndexAt(lines, 110)).toBe(0);
    expect(lineIndexAt(lines, 140)).toBe(1);
  });

  it("picks the nearest line when the pointer is just outside", () => {
    expect(lineIndexAt(lines, 122)).toBe(0);
    expect(lineIndexAt(lines, 128)).toBe(1);
    expect(lineIndexAt(lines, 150)).toBe(1);
  });

  it("returns 0 when there are no lines", () => {
    expect(lineIndexAt([], 110)).toBe(0);
  });
});
