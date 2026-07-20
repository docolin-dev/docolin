// A `tab_choice` bucket is a tab's label, taken from a beacon body and printed verbatim on the
// doco's public stats page, so it is only kept when the doco really has a tab by that name. The
// k floor is no defence: it withholds a rare value, not a repeated one, and 25 scripted beacons
// are cheap.

import type { Root, RootContent } from "mdast";
import { boundBucketValue } from "$lib/analytics/buckets";
import { createDocomdParser } from "$lib/markdown/parse-phase";

/**
 * The marker a tab opener starts with. Used only to skip bodies that cannot contain a tab: the
 * marker is a literal substring of every opener, so a body without it needs no parse.
 */
export const TAB_MARKER = "===";

// The renderer's own parse phase, so no clickable tab is missed. Deliberately a superset: steps,
// cards, accordion and inputs render only their first list, so a nested label can survive here.
const processor = createDocomdParser();

function collectLabels(node: Root | RootContent, into: Set<string>): void {
  if (node.type === "docoTab") {
    const label = boundBucketValue(node.label);
    if (label.length > 0) into.add(label);
  }
  if ("children" in node) {
    for (const child of node.children) collectLabels(child, into);
  }
}

/** The tab labels a doco source declares, bounded the way the beacon bounds them. */
export function tabLabelsInSource(source: string): Set<string> {
  const labels = new Set<string>();
  if (!source.includes(TAB_MARKER)) return labels;
  collectLabels(processor.parse(source), labels);
  return labels;
}
