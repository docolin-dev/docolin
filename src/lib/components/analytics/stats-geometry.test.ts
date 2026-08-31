import { describe, expect, test } from "bun:test";
import { PUBLIC_STATS_METRICS } from "$lib/analytics/subject-stats";
import { STATS_TILE_GRID_CLASS, statsTileClass } from "./stats-geometry";

const COUNT = PUBLIC_STATS_METRICS.length;
const classesOf = (index: number, count: number): Set<string> =>
  new Set(statsTileClass(index, count).split(" ").filter(Boolean));

test("the grid holds exactly as many columns as there are metrics", () => {
  // The class list is written out because Tailwind only generates names it can see, so nothing
  // but this test keeps it in step with the count that decides every tile's borders.
  expect(STATS_TILE_GRID_CLASS).toContain(`@3xl:grid-cols-${String(COUNT)}`);
});

describe("statsTileClass", () => {
  test("draws no bottom border on the last row", () => {
    // Off by one here doubles the grid's own outer border on one edge, or leaves a rule hanging
    // under the final row. With five tiles the last row is the fifth alone.
    for (let index = 0; index < COUNT - 1; index++) {
      expect(classesOf(index, COUNT).has("border-b")).toBe(true);
    }
    expect(classesOf(COUNT - 1, COUNT).has("border-b")).toBe(false);

    // With an even count the last row is a pair, and both of them end it.
    expect(classesOf(2, 4).has("border-b")).toBe(false);
    expect(classesOf(3, 4).has("border-b")).toBe(false);
    expect(classesOf(1, 4).has("border-b")).toBe(true);
  });

  test("spans the odd tile left over by a two-column grid", () => {
    expect(classesOf(COUNT - 1, COUNT).has("col-span-2")).toBe(true);
    expect(classesOf(3, 4).has("col-span-2")).toBe(false);
  });

  test("turns every vertical rule into a left border once the grid is one row", () => {
    // The first tile draws none: the grid's own border is already there.
    expect(classesOf(0, COUNT).has("@3xl:border-l")).toBe(false);
    expect(classesOf(1, COUNT).has("@3xl:border-l")).toBe(true);
    for (let index = 0; index < COUNT; index++) {
      const classes = classesOf(index, COUNT);
      if (classes.has("border-r")) expect(classes.has("@3xl:border-r-0")).toBe(true);
      if (classes.has("border-b")) expect(classes.has("@3xl:border-b-0")).toBe(true);
    }
  });
});
