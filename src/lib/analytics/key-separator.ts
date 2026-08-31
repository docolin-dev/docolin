/**
 * ASCII unit separator, U+001F, for joining fields into one key. Built from its code point
 * rather than written as a literal, because a raw control byte in source is invisible to every
 * reviewer.
 *
 * It cannot occur in an address, a UA class, a uuid, or a metric name, which is the whole point.
 * Concatenating fields without an unambiguous delimiter would let address `1.2.3.4` with class
 * `browser` hash identically to address `1.2.3.4b` with class `rowser`, silently merging two
 * readers into one; the same collision would merge two counter rows. A bucket is the one
 * reader-supplied field that could carry one, and every field joined after a bucket is machine
 * generated and separator-free, so a bucket cannot shift a split.
 */
export const FIELD_SEPARATOR = String.fromCharCode(0x1f);

/** Joins field values into a single key that cannot collide across different field splits. */
export function joinKeyParts(...parts: readonly string[]): string {
  return parts.join(FIELD_SEPARATOR);
}
