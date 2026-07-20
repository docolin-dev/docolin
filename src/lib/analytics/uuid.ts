/**
 * Whether a value is safe to compare against a Postgres `uuid` column.
 *
 * The character set is checked, not just the shape. A 36-character string with hyphens in the
 * right places but a non-hex digit still fails a `uuid` cast, and these ids reach queries built
 * from public beacon input: one such value throws mid-query, which fails the whole day's rollup
 * on every retry rather than dropping one row. The guard form narrows `unknown` to `string`, so
 * `string` call sites work too.
 */
export function isUuid(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 36) return false;
  for (let index = 0; index < 36; index += 1) {
    const character = value[index];
    if (index === 8 || index === 13 || index === 18 || index === 23) {
      if (character !== "-") return false;
      continue;
    }
    const isHex =
      (character >= "0" && character <= "9") ||
      (character >= "a" && character <= "f") ||
      (character >= "A" && character <= "F");
    if (!isHex) return false;
  }
  return true;
}
