/**
 * The stats tile grid: two columns on a narrow viewport, one row per tile once it is wide.
 *
 * Written out rather than built from the metric count, because Tailwind generates only the class
 * names it can see in the source. It still has to agree with that count, since `statsTileClass`
 * computes each tile's edges from it and a five-column grid holding six tiles' borders draws
 * rules that stop mid-row.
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
  const classes = ["min-w-0 px-3 py-3 @sm:px-4 @3xl:min-h-24 @3xl:px-5 @3xl:py-4"];
  // Share label and value rows so wrapped translations keep the numbers on one baseline.
  if (count % 2 === 1 && index === count - 1) {
    classes.push(
      "col-span-2 flex flex-wrap items-baseline justify-between gap-x-3 @3xl:col-span-1 @3xl:block",
    );
  } else {
    classes.push(
      "row-span-2 grid grid-rows-subgrid [&>span:first-child]:self-end @3xl:row-span-1 @3xl:block",
    );
  }
  if (index % 2 === 0 && index < count - (count % 2)) {
    classes.push("border-foreground/10 border-r @3xl:border-r-0");
  }
  if (!isLastRow) classes.push("border-foreground/10 border-b @3xl:border-b-0");
  if (index > 0) classes.push("@3xl:border-foreground/10 @3xl:border-l");
  return classes.join(" ");
}

/** The height every activity and score plot draws at, and every one of their placeholders. */
export const CHART_PLOT_HEIGHT = "h-56 sm:h-72";

// The default 20px gutter puts four-digit ticks outside a phone's page margin.
export function chartPadding(
  width: number,
): { left: number; top: number; right: number } | undefined {
  return width < 640 ? { left: 44, top: 8, right: 2 } : undefined;
}
