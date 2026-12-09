import { h } from "hastscript";
import type { Element, ElementContent, Root } from "hast";
import { SKIP, visit } from "unist-util-visit";
import { m } from "$paraglide/messages";
import { iconHast } from "./icons.ts";

// Wraps rendered Markdown tables in a bordered `.doco-table-frame` containing a
// hover-revealed header action overlay (`.doco-table-actions`) and a
// horizontally scrollable `.doco-table` viewport for copying the table or
// selecting cells, rows, columns, and ranges.
// Runs AFTER rehypeAnnotations so `{ .annotate }` tables still see their
// trailing `<ol>` sibling, and skips chart source tables (`sr-only` inside
// `.doco-chart`).

// Columns in 4+ column tables are classified by their body content so wide
// scrolling tables look intentional instead of cramped:
// - Short columns (every body cell <= 24 chars, e.g. `eu-central`, `10,000 req/m`,
//   `bun run lint`) stay single-line (`doco-col-nowrap`) instead of splitting at
//   hyphens or spaces once horizontal scroll kicks in.
// - Prose columns (at least one multi-word body cell >= 36 chars, e.g. Notes or
//   Description) keep a readable floor width (`doco-col-prose`) so they never
//   collapse to one-word skyscrapers.
const WIDE_TABLE_MIN_COLS = 4;
const SHORT_COL_MAX_CHARS = 24;
const PROSE_CELL_MIN_CHARS = 36;

function hasClass(node: Element, name: string): boolean {
  const cls = node.properties.className;
  return Array.isArray(cls) && cls.includes(name);
}

function addClass(node: Element, name: string): void {
  const cls = node.properties.className;
  if (Array.isArray(cls)) {
    if (!cls.includes(name)) cls.push(name);
  } else {
    node.properties.className = [name];
  }
}

function isSkippedTextNode(node: Element): boolean {
  if (hasClass(node, "katex-mathml") || hasClass(node, "code-annotation")) return true;
  if (
    node.properties.dataFootnoteRef !== undefined ||
    node.properties["data-footnote-ref"] !== undefined
  ) {
    return true;
  }
  return false;
}

function plainText(node: ElementContent): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element" || isSkippedTextNode(node)) return "";
  let out = "";
  for (const child of node.children) out += plainText(child);
  return out;
}

function childElements(node: Element, tagName?: string): Element[] {
  const out: Element[] = [];
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (tagName === undefined || child.tagName === tagName) out.push(child);
  }
  return out;
}

function hasBodyRows(table: Element): boolean {
  for (const tbody of childElements(table, "tbody")) {
    if (childElements(tbody, "tr").length > 0) return true;
  }
  return false;
}

function classifyColumns(table: Element): void {
  const sections = childElements(table);
  const bodyRows: Element[] = [];
  let colCount = 0;

  for (const section of sections) {
    if (section.tagName !== "thead" && section.tagName !== "tbody") continue;
    for (const row of childElements(section, "tr")) {
      const cells = childElements(row).filter(
        (cell) => cell.tagName === "th" || cell.tagName === "td",
      );
      if (cells.length > colCount) colCount = cells.length;
      if (section.tagName === "tbody") bodyRows.push(row);
    }
  }

  if (colCount < WIDE_TABLE_MIN_COLS || bodyRows.length === 0) return;

  const maxLen = new Array<number>(colCount).fill(0);
  const proseCols = new Set<number>();

  for (const row of bodyRows) {
    const cells = childElements(row, "td");
    for (let col = 0; col < cells.length; col += 1) {
      const text = plainText(cells[col]).trim();
      if (text.length > maxLen[col]) maxLen[col] = text.length;
      if (text.length >= PROSE_CELL_MIN_CHARS && text.includes(" ")) {
        proseCols.add(col);
      }
    }
  }

  const nowrapCols = new Set<number>();
  for (let col = 0; col < colCount; col += 1) {
    if (!proseCols.has(col) && maxLen[col] > 0 && maxLen[col] <= SHORT_COL_MAX_CHARS) {
      nowrapCols.add(col);
    }
  }

  if (proseCols.size === 0 && nowrapCols.size === 0) return;

  for (const row of bodyRows) {
    const cells = childElements(row, "td");
    for (const col of proseCols) {
      const cell = cells.at(col);
      if (cell !== undefined) addClass(cell, "doco-col-prose");
    }
    for (const col of nowrapCols) {
      const cell = cells.at(col);
      if (cell !== undefined) addClass(cell, "doco-col-nowrap");
    }
  }
}

// Hover-revealed action overlay pinned vertically centered on the right edge of
// the table header (mirroring code-block copy/select). Wide tables scroll
// cleanly underneath it while `:last-child` right padding keeps the rightmost
// header clear of the icons. English fallbacks live in cached HTML and are
// localized by the client enhancer (tables.ts) on mount.
function tableActions(selectable: boolean): Element {
  const selectLabel = m.doco_table_select({}, { locale: "en" });
  const copyLabel = m.doco_table_copy({}, { locale: "en" });
  const buttons: ElementContent[] = [];
  if (selectable) {
    buttons.push(
      h(
        "button",
        {
          type: "button",
          class: ["doco-table-btn", "doco-table-select"],
          "data-table-select": "",
          "aria-pressed": "false",
          "aria-label": selectLabel,
          title: selectLabel,
        },
        [iconHast("text-select", "size-3.5")],
      ),
    );
  }
  buttons.push(
    h(
      "button",
      {
        type: "button",
        class: ["doco-table-btn", "doco-table-copy"],
        "data-table-copy": "",
        "aria-label": copyLabel,
        title: copyLabel,
      },
      [
        iconHast("copy", "doco-table-copy-icon size-3.5"),
        iconHast("check", "doco-table-check-icon size-3.5 text-emerald-600 dark:text-emerald-400"),
      ],
    ),
  );
  return h("div", { class: ["doco-table-actions", "not-prose"] }, buttons);
}

/** rehype: wrap non-chart tables in a `.doco-table-frame` with a
 *  hover-revealed header action overlay, a keyboard-scrollable `.doco-table`
 *  viewport, and column sizing hints. */
export function rehypeTables() {
  return (tree: Root): undefined => {
    visit(tree, "element", (node, index, parent) => {
      if (node.tagName !== "table" || parent === undefined || index === undefined) return;
      if (hasClass(node, "sr-only")) return;
      if (
        parent.type === "element" &&
        (hasClass(parent, "doco-chart") || hasClass(parent, "doco-table"))
      ) {
        return;
      }

      classifyColumns(node);

      const selectable = hasBodyRows(node);
      // Scrollable viewports receive tabindex="0" and role="region" client-side
      // only when they actually overflow horizontally (tables.ts).
      const viewport = h("div", { class: ["doco-table"] }, [node]);
      parent.children[index] = h("div", { class: ["doco-table-frame", "my-6"] }, [
        tableActions(selectable),
        viewport,
      ]);
      return SKIP;
    });
  };
}
