// The tab labels a doco body declares. Read at sync time into versions.tab_labels, where the
// rollup checks a `tab_choice` observation against them: that bucket is a label the reader
// picked, printed verbatim on the public stats page, so only a label the doco really has may be
// kept. The k floor is no defence there, since it withholds a rare value, not a repeated one,
// and 25 scripted beacons are cheap.

import type { Root, RootContent } from "mdast";
import { boundBucketValue } from "$lib/analytics/buckets";
import { createDocomdParser } from "$lib/markdown/parse-phase";

/**
 * The marker a tab opener starts with. Used only to skip bodies that cannot contain a tab: the
 * marker is a literal substring of every opener, so a body without it needs no parse.
 */
export const TAB_MARKER = "===";

// The renderer's own parse phase, so no clickable tab is missed. Collects every declared label,
// including ones nested where the renderer shows only the first list.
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
