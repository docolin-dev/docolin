/**
 * A country code as the reader's locale names it, falling back to the code itself.
 *
 * Shared by the two views of one breakdown, because the map's GeoJSON carries English names only
 * and reading them off the feature would name the same bucket differently in each view.
 *
 * The shape is checked rather than the throw caught. `Intl.DisplayNames.of` accepts a two-letter
 * or three-digit region and raises RangeError on anything else, and Cloudflare reports `T1`,
 * `A1` and `A2` for Tor, anonymous proxies and satellite links. Those reach this function as
 * stored buckets, so an unchecked call takes down the whole panel on a doco that has such
 * readers. A code we cannot name is shown as itself, which is what an unrecognised region
 * already does.
 */
export function countryName(code: string, locale: string): string {
  if (!isRegionCode(code)) return code;
  return new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code;
}

function isRegionCode(code: string): boolean {
  if (code.length === 2) {
    return isBetween(code[0], "A", "Z") && isBetween(code[1], "A", "Z");
  }
  if (code.length !== 3) return false;
  return (
    isBetween(code[0], "0", "9") && isBetween(code[1], "0", "9") && isBetween(code[2], "0", "9")
  );
}

function isBetween(character: string, low: string, high: string): boolean {
  const upper = character.toUpperCase();
  return upper >= low && upper <= high;
}
