const BASE_SERIES_COUNT = 8;
const FOREGROUND_MIX_PER_ROUND = 0.18;
const FNV_OFFSET_BASIS = 2_166_136_261;
const FNV_PRIME = 16_777_619;

/** Number of independently validated categorical colors before tonal variants begin. */
export const CHART_SERIES_BASE_COUNT = BASE_SERIES_COUNT;

/**
 * Reads the theme's `--radius` token and returns it in px for LayerChart's numeric
 * `radius` prop (which can't take the CSS var directly). Sourcing it from the stylesheet
 * keeps bars in sync with the theme instead of hardcoding a value; overrides LayerChart's
 * rounded default. Returns 0 off the client, where the token can't be resolved.
 */
export function chartBarRadiusPx(): number {
  if (typeof document === "undefined") return 0;
  const styles = getComputedStyle(document.documentElement);
  const raw = styles.getPropertyValue("--radius").trim();
  if (raw.length === 0) return 0;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value)) return 0;
  if (raw.endsWith("rem")) return value * (Number.parseFloat(styles.fontSize) || 16);
  return value;
}

/**
 * Returns a deterministic, theme-aware categorical chart color for a stable series index.
 *
 * The first eight entries use the validated light and dark palettes from layout.css. Later
 * entries derive progressively stronger foreground mixes from those same colors instead of
 * cycling back to an indistinguishable duplicate.
 */
export function chartSeriesColor(index: number): string {
  return colorFromPalette(index, "chart-series");
}

/** Steps in the ordered (sequential) ramp defined in layout.css. */
const RAMP_STEPS = 5;

/**
 * A color from the ordered ramp for step `index` of `count`.
 *
 * The ramp is five tokens, but an ordered breakdown can have more buckets than that: reading
 * time has seven, click rank eight. Falling past the last token into the categorical palette
 * would paint the final buckets as if they were a different series, so the steps in between are
 * mixed from their neighbours instead. The ramp keeps its endpoints, which are the values
 * checked against both themes.
 */
export function orderedRampColor(index: number, count: number): string {
  if (count <= 1) return "var(--chart-1)";
  const position = (Math.min(Math.max(index, 0), count - 1) / (count - 1)) * (RAMP_STEPS - 1);
  const lower = Math.floor(position);
  const share = Math.round((position - lower) * 100);
  if (share === 0) return `var(--chart-${String(lower + 1)})`;
  const upper = Math.min(lower + 2, RAMP_STEPS);
  return `color-mix(in oklab, var(--chart-${String(upper)}) ${String(share)}%, var(--chart-${String(lower + 1)}))`;
}

/** Maps each version id to its stable color by its position in the given display order. */
export function versionColorMap(versionIds: readonly string[]): Map<string, string> {
  return new Map(versionIds.map((versionId, index) => [versionId, chartSeriesColor(index)]));
}

/** Assigns colors by stable key hash, independent of the current display ranking. */
export function chartSeriesColorsForKeys(keys: readonly string[]): Map<string, string> {
  const uniqueKeys = [...new Set(keys)].sort((left, right) => {
    const hashDifference = hashKey(left) - hashKey(right);
    return hashDifference === 0 ? left.localeCompare(right) : hashDifference;
  });
  return new Map(uniqueKeys.map((key, index) => [key, chartSeriesColor(index)]));
}

function hashKey(key: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

function colorFromPalette(index: number, palette: "chart-series"): string {
  const normalizedIndex = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0;
  const slot = (normalizedIndex % BASE_SERIES_COUNT) + 1;
  const round = Math.floor(normalizedIndex / BASE_SERIES_COUNT);
  const baseColor = `var(--${palette}-${String(slot)})`;
  if (round === 0) return baseColor;

  const baseWeight = 100 / (1 + round * FOREGROUND_MIX_PER_ROUND);
  return `color-mix(in oklch, ${baseColor} ${baseWeight.toFixed(3)}%, var(--chart-series-mix))`;
}
