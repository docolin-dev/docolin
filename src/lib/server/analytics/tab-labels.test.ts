import { describe, expect, test } from "bun:test";
import { fromHtml } from "hast-util-from-html";
import { h } from "hastscript";
import { visit } from "unist-util-visit";
import { boundBucketValue } from "$lib/analytics/buckets";
import { createMarkdownRenderer } from "$lib/markdown/render";
import { tabLabelsInSource } from "./tab-labels";

/** A non-breaking space, built from its code point so the byte is never invisible in this file. */
const NBSP = String.fromCharCode(0xa0);

/**
 * The labels a reader can actually beacon, read off the rendered HTML.
 *
 * `content-tabs.ts` sends `data-tab-label` verbatim as the `tab_choice` bucket, so whatever
 * appears here is a value the rollup must accept. Parsed rather than string-matched, so a label
 * carrying a quote or an entity is compared as the browser would see it.
 */
async function clickableLabels(source: string): Promise<Set<string>> {
  const render = createMarkdownRenderer((code) =>
    Promise.resolve(h(null, [h("pre", [h("code", code)])])),
  );
  const tree = fromHtml(await render(source), { fragment: true });
  const labels = new Set<string>();
  visit(tree, "element", (node) => {
    const label = node.properties.dataTabLabel;
    if (typeof label === "string") labels.add(label);
  });
  return labels;
}

describe("tabLabelsInSource", () => {
  test("accepts every label the renderer makes clickable", async () => {
    const source = [
      "# Install",
      "",
      '=== "Bun"',
      "    bun install",
      "=== Unquoted",
      "    still a tab",
      "",
      "!!! note",
      '    === "InAdmonition"',
      "        nested under a callout",
      "",
      "> === InQuote",
      ">     inside a blockquote",
      "",
      '- === "ListSameLine"',
      "      on the list marker line",
      "",
      `=== "${"Long".repeat(30)}"`,
      "    a label past the bucket bound",
    ].join("\n");

    const clickable = await clickableLabels(source);
    // A label missing here is a click the rollup silently drops, for good. Compared through
    // boundBucketValue because that is what the beacon sends and what the rollup matches on.
    expect(clickable.size).toBeGreaterThan(0);
    for (const label of clickable) {
      expect(tabLabelsInSource(source).has(boundBucketValue(label))).toBe(true);
    }
  });

  test("a label that only looks like a tab opener is not accepted", async () => {
    // Each of these renders as ordinary content, so no reader can ever click it. Accepting one
    // would let 25 scripted beacons publish its text on the public stats page.
    const cases = [
      ['```markdown\n=== "InFence"\n    body\n```', "InFence"],
      ['    === "IndentedCode"', "IndentedCode"],
      ['<div>\n=== "InHtml"\n</div>', "InHtml"],
      ['$$\n=== "InMath"\n$$', "InMath"],
      // A non-breaking space is not markdown whitespace, so this is a paragraph. String.trim()
      // disagrees, which is exactly how a hand-rolled scan drifts from the tokenizer.
      [`${NBSP}=== "Nbsp"\n    body`, "Nbsp"],
      ['==== "FourEquals"\n    body', "FourEquals"],
      ['===+ "MkDocsOnly"\n    body', "MkDocsOnly"],
      ['prose === "MidLine"', "MidLine"],
    ] as const;

    for (const [source, label] of cases) {
      expect(await clickableLabels(source)).toEqual(new Set());
      expect(tabLabelsInSource(source).has(label)).toBe(false);
    }
  });

  test("a label is bounded the same way the beacon bounds it", () => {
    // The beacon cuts a bucket before sending it, so an uncut label here would never match.
    const long = "L".repeat(87);
    const labels = tabLabelsInSource(`=== "${long}"\n    body\n`);

    expect(labels.has(long.slice(0, 80))).toBe(true);
    expect(labels.has(long)).toBe(false);
  });

  test("a label the doco does not declare is absent", () => {
    const labels = tabLabelsInSource('=== "Linux"\n    ok\n');

    expect(labels.has("Linux")).toBe(true);
    expect(labels.has("BUY CRYPTO NOW")).toBe(false);
  });
});
