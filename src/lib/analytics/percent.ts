/** Whole-number percentage of a total, guarding an empty total (returns 0 rather than NaN). */
export function percentOfTotal(value: number, total: number): number {
  return total === 0 ? 0 : Math.round((value / total) * 100);
}
