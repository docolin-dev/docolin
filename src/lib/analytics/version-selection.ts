/**
 * Keeps only the version ids that still exist, so a reloaded or changed version set can never
 * leave a stale selection behind. An empty result is allowed (the reader may have cleared it).
 * Returns null when nothing changed, so a caller reassigns its state only on a real change.
 */
export function prunedVersionIds(
  selected: readonly string[],
  versions: readonly { versionId: string }[],
): string[] | null {
  const available = new Set(versions.map((version) => version.versionId));
  const kept = selected.filter((id) => available.has(id));
  return kept.length === selected.length ? null : kept;
}
