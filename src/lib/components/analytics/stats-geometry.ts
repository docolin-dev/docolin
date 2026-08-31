// Dimensions a rendered surface and the placeholder that reserves it have to agree on.
//
// Every figure on a stats page arrives after hydration, so each one is a placeholder first. A
// placeholder that reserves the wrong height is a layout shift, and the two are far apart in the
// source, in different files, which is exactly the condition under which a copy drifts. Anything
// both sides need is stated once here.

/**
 * The stats tile grid: two columns on a narrow viewport, one row per tile once it is wide.
 *
 * Written out rather than built from the metric count, because Tailwind generates only the class
 * names it can see in the source. It still has to agree with that count, since `statsTileClass`
 * computes each tile's edges from it and a five-column grid holding six tiles' borders draws
 * rules that stop mid-row. A test asserts the two agree.
 */
export const STATS_TILE_GRID_CLASS =
  "border-foreground/12 grid grid-cols-2 border @3xl:grid-cols-5";

/**
 * The border and span classes for one metric tile in that grid.
 *
 * Which edges a tile draws depends on both its index and how many tiles there are: the last row
 * draws no bottom border, an odd count leaves the final tile spanning both columns, and every
 * vertical rule becomes a left border once the grid is a single row.
 */
export function statsTileClass(index: number, count: number): string {
  const isLastRow = index >= count - (count % 2 === 0 ? 2 : 1);
  const classes = ["min-h-24 px-4 py-4 sm:px-5"];
  if (index % 2 === 0 && index < count - (count % 2)) {
    classes.push("border-foreground/10 border-r @3xl:border-r-0");
  }
  if (!isLastRow) classes.push("border-foreground/10 border-b @3xl:border-b-0");
  if (index > 0) classes.push("@3xl:border-foreground/10 @3xl:border-l");
  if (count % 2 === 1 && index === count - 1) classes.push("col-span-2 @3xl:col-span-1");
  return classes.join(" ");
}

/** The height every activity and score plot draws at, and every one of their placeholders. */
export const CHART_PLOT_HEIGHT = "h-64 sm:h-72";

/** The map is taller than a plot, so it reserves its own height. */
export const MAP_PLOT_HEIGHT = "h-72 sm:h-80";
