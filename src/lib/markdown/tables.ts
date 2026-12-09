// Client-only enhancement for rendered Markdown tables (.doco-table-frame):
// - One-click copy of the whole table as aligned GFM Markdown from the
//   hover-revealed top-right header overlay.
// - Toggleable spreadsheet-style selection mode (`data-selecting`):
//   - Slim sticky left rail with real button controls for 1-click / drag row
//     selection and 1-click corner select-all (cleanly removed on exit).
//   - 1-click / drag column headers to pick columns.
//   - Click / drag body cells for single cells or rectangular ranges.
//   - Full keyboard grid navigation (Arrows, Shift+Arrows, Enter, Space, Ctrl+A)
//     plus Shift range extend, Ctrl/Cmd toggle, Escape exit, and Ctrl/Cmd+C copy.
// Single set of delegated listeners handles every table on the page.

import { toast } from "svelte-sonner";
import { m } from "$paraglide/messages";
import { escapeMarkdownCellText, type ColumnAlign } from "./render/chart-data.ts";
import {
  cellKey,
  collapseCellText,
  formatTableSelection,
  fullSelectedColumns,
  fullSelectedRows,
  hasSelectedCell,
  selectAll,
  selectCell,
  selectColumn,
  selectColumnRange,
  selectRect,
  selectRow,
  selectRowRange,
  toggleCell,
  toggleColumn,
  toggleRow,
  type CellCoord,
} from "./table-select.ts";

interface GridPos {
  /** -1 = header row (thead), 0..N-1 = body rows. */
  row: number;
  /** -1 = sticky rail column, 0..M-1 = data columns. */
  col: number;
}

interface TableState {
  selection: Set<string>;
  anchor: CellCoord | null;
  anchorCol: number | null;
  anchorRow: number | null;
  focusPos: GridPos;
}

interface DragState {
  frame: HTMLElement;
  table: HTMLTableElement;
  kind: "cell" | "col" | "row";
  pointerId: number;
  lastCell: HTMLTableCellElement | null;
}

const RAIL_CLASS = "doco-table-rail";

const states = new WeakMap<HTMLElement, TableState>();
const copyTimers = new Map<HTMLElement, number>();
const observedElements = new Set<Element>();
let resizeObserver: ResizeObserver | null = null;
let activeFrame: HTMLElement | null = null;
let drag: DragState | null = null;
let suppressNextClick = false;
let suppressResetTimer: number | null = null;
let pendingPointerId: number | null = null;
let lastPointerType = "";

function syncHeaderHeight(thead: HTMLTableSectionElement): void {
  const frame = thead.closest<HTMLElement>(".doco-table-frame");
  if (frame === null) return;
  const height = thead.getBoundingClientRect().height;
  if (height > 0) {
    frame.style.setProperty("--doco-actions-h", `${String(height)}px`);
  } else {
    frame.style.removeProperty("--doco-actions-h");
  }
}

function syncViewportScrollable(viewport: HTMLElement): void {
  const scrollable = viewport.scrollWidth > viewport.clientWidth + 1;
  if (scrollable) {
    viewport.setAttribute("tabindex", "0");
    viewport.setAttribute("role", "region");
    viewport.setAttribute("aria-label", m.doco_table_scroll_region());
  } else {
    viewport.removeAttribute("tabindex");
    viewport.removeAttribute("role");
    viewport.removeAttribute("aria-label");
  }
}

function ensureResizeObserver(): ResizeObserver | null {
  if (resizeObserver !== null || typeof ResizeObserver === "undefined") return resizeObserver;
  resizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      if (entry.target instanceof HTMLTableSectionElement) {
        syncHeaderHeight(entry.target);
        const viewport = entry.target.closest<HTMLElement>(".doco-table");
        if (viewport !== null) syncViewportScrollable(viewport);
      } else if (entry.target instanceof HTMLTableElement) {
        const viewport = entry.target.closest<HTMLElement>(".doco-table");
        if (viewport !== null) syncViewportScrollable(viewport);
      } else if (
        entry.target instanceof HTMLElement &&
        entry.target.classList.contains("doco-table")
      ) {
        syncViewportScrollable(entry.target);
      }
    }
  });
  return resizeObserver;
}

function getState(frame: HTMLElement): TableState {
  let state = states.get(frame);
  if (state === undefined) {
    state = {
      selection: new Set(),
      anchor: null,
      anchorCol: null,
      anchorRow: null,
      focusPos: { row: 0, col: 0 },
    };
    states.set(frame, state);
  }
  return state;
}

function clearState(state: TableState): void {
  state.selection.clear();
  state.anchor = null;
  state.anchorCol = null;
  state.anchorRow = null;
}

function isRailCell(cell: Element): boolean {
  return cell.classList.contains(RAIL_CLASS);
}

function isFootnoteRef(el: Element): boolean {
  if (el.hasAttribute("data-footnote-ref")) return true;
  if (el.tagName === "SUP" && el.querySelector(":scope > a[data-footnote-ref]") !== null) {
    return true;
  }
  return false;
}

function readKatexSource(el: Element, preserveSpaces = false): string {
  const annotation = el.querySelector('annotation[encoding="application/x-tex"]');
  const raw = annotation?.textContent ?? "";
  if (raw.trim().length > 0) {
    return preserveSpaces
      ? raw.split("\r").join(" ").split("\n").join(" ").trim()
      : collapseCellText(raw);
  }
  const htmlSpan = el.querySelector(".katex-html");
  return collapseCellText(htmlSpan?.textContent ?? "");
}

function collapseInlineWhitespace(raw: string): string {
  let out = "";
  let inSpace = false;
  for (const ch of raw) {
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (!inSpace) {
        out += " ";
        inSpace = true;
      }
    } else {
      out += ch;
      inSpace = false;
    }
  }
  return out;
}

// Keep pipes preceded by an odd number of backslashes inside code spans so GFM
// never splits the cell on `|` or `\\|` (bare `|` becomes `\|` and round-trips).
function escapePipesForCodeSpan(raw: string): string {
  let out = "";
  let slashes = 0;
  for (const ch of raw) {
    if (ch === "\\") {
      slashes += 1;
      out += ch;
    } else if (ch === "|") {
      if (slashes % 2 === 0) out += "\\";
      out += "|";
      slashes = 0;
    } else {
      slashes = 0;
      out += ch;
    }
  }
  return out;
}

// Replace unescaped pipes in LaTeX formulas with `\vert ` so math inside a GFM
// table cell never splits columns, while preserving LaTeX norms like `\|`.
function escapePipesForMath(raw: string): string {
  let out = "";
  let slashes = 0;
  for (const ch of raw) {
    if (ch === "\\") {
      slashes += 1;
      out += ch;
    } else if (ch === "|") {
      if (slashes % 2 === 0) {
        out += "\\vert ";
      } else {
        out += "|";
      }
      slashes = 0;
    } else {
      slashes = 0;
      out += ch;
    }
  }
  return out;
}

function wrapCodeSpan(raw: string): string {
  const singleLine = raw.split("\r").join(" ").split("\n").join(" ");
  const pipeSafe = escapePipesForCodeSpan(singleLine);
  let maxRun = 0;
  let run = 0;
  for (const ch of pipeSafe) {
    if (ch === "`") {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad =
    pipeSafe.startsWith("`") ||
    pipeSafe.endsWith("`") ||
    (pipeSafe.startsWith(" ") && pipeSafe.endsWith(" ") && pipeSafe.trim().length > 0);
  return needsPad ? `${fence} ${pipeSafe} ${fence}` : `${fence}${pipeSafe}${fence}`;
}

function escapeLinkDestination(href: string): string {
  return href
    .split("\\")
    .join("\\\\")
    .split("&")
    .join("\\&")
    .split("|")
    .join("%7C")
    .split(" ")
    .join("%20")
    .split("(")
    .join("\\(")
    .split(")")
    .join("\\)");
}

function escapeLinkTitle(title: string): string {
  return title
    .split("\\")
    .join("\\\\")
    .split('"')
    .join('\\"')
    .split("|")
    .join("\\|")
    .split("&")
    .join("\\&")
    .split("\r")
    .join("&#13;")
    .split("\n")
    .join("&#10;");
}

function canUseAngleAutolink(href: string): boolean {
  if (!href.startsWith("http://") && !href.startsWith("https://")) return false;
  for (const ch of href) {
    if (ch <= " " || ch === "|" || ch === "<" || ch === ">" || ch === "\\") return false;
  }
  return true;
}

function wrapInlineMarker(inner: string, marker: string): string {
  const trimmed = inner.trim();
  if (trimmed.length === 0) return inner;
  const lead = inner.startsWith(" ") ? " " : "";
  const trail = inner.endsWith(" ") ? " " : "";
  return `${lead}${marker}${trimmed}${marker}${trail}`;
}

function inlineStyleMarker(node: Node): string | null {
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const tag = (node as Element).tagName;
  if (tag === "STRONG" || tag === "B") return "**";
  if (tag === "EM" || tag === "I") return "*";
  if (tag === "DEL" || tag === "S") return "~~";
  return null;
}

function readYoutubeAlt(el: Element): string {
  const rawLabel = el.getAttribute("aria-label") ?? "";
  const prefix = "Play the YouTube video: ";
  return rawLabel.startsWith(prefix) ? rawLabel.slice(prefix.length) : "";
}

// Extract clean visible plain text from a table cell, skipping `{ .annotate }`
// badges, footnote reference superscripts, and duplicate KaTeX layers. Live
// `{{ expr }}` variable values are read straight from the current DOM text.
function collectCellPlainText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  if (el.classList.contains("code-annotation") || isFootnoteRef(el)) return "";
  if (el.classList.contains("katex")) return readKatexSource(el);
  if (el.tagName === "BR") return " ";
  if (el.tagName === "IMG") return el.getAttribute("alt") ?? "";
  if (el.tagName === "VIDEO") return el.getAttribute("aria-label") ?? "";
  if (el.classList.contains("doco-youtube")) return readYoutubeAlt(el);
  let out = "";
  for (const child of el.childNodes) out += collectCellPlainText(child);
  return out;
}

function collectChildrenMarkdown(parent: Node): string {
  const children = parent.childNodes;
  let inner = "";
  for (let i = 0; i < children.length; i++) {
    const marker = inlineStyleMarker(children[i]);
    if (marker !== null) {
      let combined = collectChildrenMarkdown(children[i]);
      while (i + 1 < children.length && inlineStyleMarker(children[i + 1]) === marker) {
        i++;
        combined += collectChildrenMarkdown(children[i]);
      }
      inner += wrapInlineMarker(combined, marker);
    } else {
      inner += collectCellMarkdown(children[i]);
    }
  }
  return inner;
}

function wrapMathSpan(tex: string): string {
  const safe = escapePipesForMath(tex);
  let maxRun = 0;
  let run = 0;
  for (const ch of safe) {
    if (ch === "$") {
      run++;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  const fence = "$".repeat(maxRun + 1);
  if (maxRun === 0) return `$${safe}$`;
  const pad = safe.startsWith("$") || safe.endsWith("$") ? " " : "";
  return `${fence}${pad}${safe}${pad}${fence}`;
}

// Serialize a table cell back to GFM inline Markdown so whole-table and
// multi-column copies round-trip code spans, links, icons, emphasis, math,
// videos, and literal punctuation without losing formatting or splitting columns.
function collectCellMarkdown(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return escapeMarkdownCellText(collapseInlineWhitespace(node.nodeValue ?? ""));
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  if (el.classList.contains("code-annotation") || isFootnoteRef(el)) return "";
  if (el.tagName.toLowerCase() === "svg") {
    const iconName = el.getAttribute("data-icon");
    return iconName !== null && iconName.length > 0 ? `:${iconName}:` : "";
  }
  if (el.classList.contains("katex")) {
    const tex = readKatexSource(el, true);
    return tex.length > 0 ? wrapMathSpan(tex) : "";
  }
  if (el.tagName === "BR") return " ";
  if (el.tagName === "CODE") return wrapCodeSpan(collectCellPlainText(el));
  if (el.tagName === "IMG") {
    const src = (el.getAttribute("src") ?? "").trim();
    const alt = escapeMarkdownCellText(collapseCellText(el.getAttribute("alt") ?? ""));
    const title = el.getAttribute("title") ?? "";
    const titlePart = title.length > 0 ? ` "${escapeLinkTitle(title)}"` : "";
    return src.length > 0 ? `![${alt}](${escapeLinkDestination(src)}${titlePart})` : alt;
  }
  if (el.tagName === "VIDEO") {
    const src = (el.getAttribute("src") ?? "").trim();
    const alt = escapeMarkdownCellText(collapseCellText(el.getAttribute("aria-label") ?? ""));
    const title = el.getAttribute("title") ?? "";
    const titlePart = title.length > 0 ? ` "${escapeLinkTitle(title)}"` : "";
    return src.length > 0 ? `![${alt}](${escapeLinkDestination(src)}${titlePart})` : alt;
  }
  if (el.classList.contains("doco-youtube")) {
    const ytId = (el.getAttribute("data-yt-id") ?? "").trim();
    const alt = escapeMarkdownCellText(collapseCellText(readYoutubeAlt(el)));
    return ytId.length > 0 ? `![${alt}](https://youtu.be/${ytId})` : alt;
  }

  const inner = collectChildrenMarkdown(el);

  if (el.tagName === "A") {
    const rawHref = el.getAttribute("href");
    if (rawHref === null) return inner;
    const href = rawHref.trim();
    const title = el.getAttribute("title") ?? "";
    const plain = collapseCellText(collectCellPlainText(el));
    if (
      href.length > 0 &&
      title.length === 0 &&
      el.childNodes.length === 1 &&
      el.firstChild?.nodeType === Node.TEXT_NODE &&
      plain === href &&
      canUseAngleAutolink(href)
    ) {
      return `<${href}>`;
    }
    const trimmed = inner.trim();
    const label = trimmed.length > 0 ? trimmed : escapeMarkdownCellText(href);
    const dest = href.length > 0 ? escapeLinkDestination(href) : title.length > 0 ? "<>" : "";
    const titlePart = title.length > 0 ? ` "${escapeLinkTitle(title)}"` : "";
    const lead = inner.startsWith(" ") ? " " : "";
    const trail = inner.endsWith(" ") ? " " : "";
    return `${lead}[${label}](${dest}${titlePart})${trail}`;
  }
  const marker = inlineStyleMarker(el);
  if (marker !== null) return wrapInlineMarker(inner, marker);
  return inner;
}

function readCellText(cell: Element): string {
  return collapseCellText(collectCellPlainText(cell));
}

function readCellMarkdown(cell: Element): string {
  return collectCellMarkdown(cell).trim();
}

function readColumnAlign(cell: HTMLTableCellElement): ColumnAlign {
  const raw = cell.getAttribute("align")?.toLowerCase();
  if (raw === "left" || raw === "center" || raw === "right") return raw;
  return null;
}

function dataCellsOf(row: HTMLTableRowElement): HTMLTableCellElement[] {
  const out: HTMLTableCellElement[] = [];
  for (const cell of row.cells) {
    if (!isRailCell(cell)) out.push(cell);
  }
  return out;
}

function readTableGrid(table: HTMLTableElement): {
  headerRow: HTMLTableRowElement | null;
  headerCells: HTMLTableCellElement[];
  bodyRows: HTMLTableRowElement[];
  colCount: number;
} {
  const headerRow = table.tHead?.rows.item(0) ?? null;
  const headerCells = headerRow === null ? [] : dataCellsOf(headerRow);
  const bodyRows: HTMLTableRowElement[] = [];
  for (const tbody of table.tBodies) {
    for (const row of tbody.rows) bodyRows.push(row);
  }
  let colCount = headerCells.length;
  for (const row of bodyRows) {
    const len = dataCellsOf(row).length;
    if (len > colCount) colCount = len;
  }
  return { headerRow, headerCells, bodyRows, colCount };
}

function readTableData(table: HTMLTableElement): {
  headers: string[];
  rows: string[][];
  markdownHeaders: string[];
  markdownRows: string[][];
  alignments: ColumnAlign[];
} {
  const { headerCells, bodyRows } = readTableGrid(table);
  const headers = headerCells.map(readCellText);
  const rows = bodyRows.map((row) => dataCellsOf(row).map(readCellText));
  const markdownHeaders = headerCells.map(readCellMarkdown);
  const markdownRows = bodyRows.map((row) => dataCellsOf(row).map(readCellMarkdown));
  const alignments = headerCells.map(readColumnAlign);
  return { headers, rows, markdownHeaders, markdownRows, alignments };
}

// Mounts a slim sticky left rail (corner select-all + 1-based row handles) with
// real <button> controls. Row handles use <td> (not <th scope="row">) so screen
// readers never announce "Select row N" as a row header for every cell, and the
// rail cells carry tabindex="-1" so WebKit/Firefox mouse-focus walks stay inside
// the active table frame.
function mountRail(table: HTMLTableElement): void {
  const { headerRow, bodyRows } = readTableGrid(table);
  if (headerRow !== null && headerRow.querySelector(":scope > [data-table-corner]") === null) {
    const corner = document.createElement("th");
    corner.scope = "col";
    corner.tabIndex = -1;
    corner.className = `${RAIL_CLASS} doco-table-corner`;
    corner.setAttribute("data-table-corner", "");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "doco-table-rail-btn";
    btn.setAttribute("data-table-corner-btn", "");
    const allLabel = m.doco_table_select_all();
    btn.setAttribute("aria-label", allLabel);
    btn.setAttribute("aria-pressed", "false");
    btn.title = allLabel;
    corner.append(btn);
    headerRow.prepend(corner);
  }
  for (const [rowIndex, row] of bodyRows.entries()) {
    if (row.querySelector(":scope > [data-table-row-handle]") !== null) continue;
    const handle = document.createElement("td");
    handle.tabIndex = -1;
    handle.className = `${RAIL_CLASS} doco-table-row-handle`;
    handle.setAttribute("data-table-row-handle", String(rowIndex));
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "doco-table-rail-btn";
    btn.setAttribute("data-table-row-btn", String(rowIndex));
    const rowLabel = m.doco_table_select_row({ row: String(rowIndex + 1) });
    btn.setAttribute("aria-label", rowLabel);
    btn.setAttribute("aria-pressed", "false");
    btn.title = rowLabel;
    btn.textContent = String(rowIndex + 1);
    handle.append(btn);
    row.prepend(handle);
  }
}

function unmountRail(table: HTMLTableElement): void {
  for (const rail of table.querySelectorAll(`.${RAIL_CLASS}`)) {
    if (rail.closest("table") === table) rail.remove();
  }
}

type CellLocation =
  | { section: "corner" }
  | { section: "row"; row: number }
  | { section: "head"; col: number }
  | { section: "body"; row: number; col: number };

function locateCell(table: HTMLTableElement, cell: HTMLTableCellElement): CellLocation | null {
  if (cell.closest("table") !== table) return null;
  const rowEl = cell.parentElement;
  if (!(rowEl instanceof HTMLTableRowElement)) return null;
  const { headerRow, headerCells, bodyRows } = readTableGrid(table);

  if (cell.hasAttribute("data-table-corner")) return { section: "corner" };
  if (cell.hasAttribute("data-table-row-handle")) {
    const rowIndex = bodyRows.indexOf(rowEl);
    return rowIndex === -1 ? null : { section: "row", row: rowIndex };
  }
  if (rowEl === headerRow) {
    const colIndex = headerCells.indexOf(cell);
    return colIndex === -1 ? null : { section: "head", col: colIndex };
  }
  const rowIndex = bodyRows.indexOf(rowEl);
  if (rowIndex === -1) return null;
  const colIndex = dataCellsOf(rowEl).indexOf(cell);
  return colIndex === -1 ? null : { section: "body", row: rowIndex, col: colIndex };
}

function locationToGridPos(location: CellLocation): GridPos {
  if (location.section === "corner") return { row: -1, col: -1 };
  if (location.section === "row") return { row: location.row, col: -1 };
  if (location.section === "head") return { row: -1, col: location.col };
  return { row: location.row, col: location.col };
}

function clampGridPos(
  pos: GridPos,
  hasHeader: boolean,
  bodyRowCount: number,
  colCount: number,
): GridPos {
  const minRow = hasHeader ? -1 : 0;
  const maxRow = bodyRowCount > 0 ? bodyRowCount - 1 : -1;
  const row = Math.max(minRow, Math.min(maxRow, pos.row));
  const maxCol = colCount > 0 ? colCount - 1 : -1;
  const col = Math.max(-1, Math.min(maxCol, pos.col));
  return { row, col };
}

function focusTargetAt(table: HTMLTableElement, pos: GridPos): HTMLElement | null {
  const { headerRow, headerCells, bodyRows } = readTableGrid(table);
  if (pos.row === -1) {
    if (pos.col === -1) {
      return headerRow?.querySelector<HTMLElement>(":scope > [data-table-corner] button") ?? null;
    }
    return headerCells.at(pos.col) ?? null;
  }
  const row = bodyRows.at(pos.row);
  if (row === undefined) return null;
  if (pos.col === -1) {
    return row.querySelector<HTMLElement>(":scope > [data-table-row-handle] button");
  }
  return dataCellsOf(row).at(pos.col) ?? null;
}

function syncFrame(frame: HTMLElement): void {
  const table = frame.querySelector("table");
  if (table === null) return;
  const state = getState(frame);
  const selecting = frame.hasAttribute("data-selecting");
  const { headerRow, headerCells, bodyRows, colCount } = readTableGrid(table);
  const fullCols = fullSelectedColumns(state.selection, bodyRows.length, colCount);
  const fullRows = fullSelectedRows(state.selection, bodyRows.length, colCount);
  const allSelected =
    bodyRows.length > 0 && colCount > 0 && state.selection.size === bodyRows.length * colCount;

  if (selecting) {
    table.setAttribute("role", "grid");
    table.setAttribute("aria-multiselectable", "true");
    state.focusPos = clampGridPos(state.focusPos, headerRow !== null, bodyRows.length, colCount);
  } else {
    table.removeAttribute("role");
    table.removeAttribute("aria-multiselectable");
  }

  const corner = headerRow?.querySelector<HTMLElement>(":scope > [data-table-corner]") ?? null;
  const cornerBtn = corner?.querySelector<HTMLButtonElement>("button") ?? null;
  if (corner !== null) {
    if (allSelected) corner.setAttribute("data-selected", "");
    else corner.removeAttribute("data-selected");
    if (cornerBtn !== null) {
      const allLabel = m.doco_table_select_all();
      cornerBtn.setAttribute("aria-label", allLabel);
      cornerBtn.setAttribute("aria-pressed", allSelected ? "true" : "false");
      cornerBtn.title = allLabel;
      cornerBtn.tabIndex =
        selecting && state.focusPos.row === -1 && state.focusPos.col === -1 ? 0 : -1;
    }
  }

  for (const [col, th] of headerCells.entries()) {
    const selected = fullCols.has(col);
    if (selected) th.setAttribute("data-selected", "");
    else th.removeAttribute("data-selected");
    if (selecting) {
      th.setAttribute("aria-selected", selected ? "true" : "false");
      th.tabIndex = state.focusPos.row === -1 && state.focusPos.col === col ? 0 : -1;
    } else {
      th.removeAttribute("aria-selected");
      th.removeAttribute("tabindex");
    }
  }

  for (const [rowIdx, tr] of bodyRows.entries()) {
    const handle = tr.querySelector<HTMLElement>(":scope > [data-table-row-handle]");
    const handleBtn = handle?.querySelector<HTMLButtonElement>("button") ?? null;
    const rowSelected = fullRows.has(rowIdx);
    if (handle !== null) {
      if (rowSelected) handle.setAttribute("data-selected", "");
      else handle.removeAttribute("data-selected");
      if (handleBtn !== null) {
        const rowLabel = m.doco_table_select_row({ row: String(rowIdx + 1) });
        handleBtn.setAttribute("aria-label", rowLabel);
        handleBtn.setAttribute("aria-pressed", rowSelected ? "true" : "false");
        handleBtn.title = rowLabel;
        handleBtn.tabIndex =
          selecting && state.focusPos.row === rowIdx && state.focusPos.col === -1 ? 0 : -1;
      }
    }
    const cells = dataCellsOf(tr);
    for (let colIdx = 0; colIdx < cells.length; colIdx += 1) {
      const td = cells[colIdx];
      const cellSelected = state.selection.has(cellKey(rowIdx, colIdx));
      if (cellSelected) td.setAttribute("data-selected", "");
      else td.removeAttribute("data-selected");
      if (selecting) {
        td.setAttribute("aria-selected", cellSelected ? "true" : "false");
        td.tabIndex = state.focusPos.row === rowIdx && state.focusPos.col === colIdx ? 0 : -1;
      } else {
        td.removeAttribute("aria-selected");
        td.removeAttribute("tabindex");
      }
    }
  }

  const selectBtn = frame.querySelector<HTMLButtonElement>("[data-table-select]");
  if (selectBtn !== null) {
    selectBtn.setAttribute("aria-pressed", selecting ? "true" : "false");
    const selectLabel = m.doco_table_select();
    selectBtn.setAttribute("aria-label", selectLabel);
    selectBtn.title = selectLabel;
  }

  const copyBtn = frame.querySelector<HTMLButtonElement>("[data-table-copy]");
  if (copyBtn !== null) {
    const copyLabel =
      state.selection.size > 0 ? m.doco_table_copy_selection() : m.doco_table_copy();
    copyBtn.setAttribute("aria-label", copyLabel);
    copyBtn.title = copyLabel;
  }
}

function focusForKeyboard(target: HTMLElement | null): void {
  if (target === null) return;
  if (typeof target.scrollIntoView === "function") {
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
  } else {
    target.focus();
  }
}

function clearClickSuppression(): void {
  suppressNextClick = false;
  pendingPointerId = null;
  if (suppressResetTimer !== null) {
    window.clearTimeout(suppressResetTimer);
    suppressResetTimer = null;
  }
}

function focusGridPos(frame: HTMLElement, table: HTMLTableElement, pos: GridPos): void {
  const state = getState(frame);
  const { headerRow, bodyRows, colCount } = readTableGrid(table);
  state.focusPos = clampGridPos(pos, headerRow !== null, bodyRows.length, colCount);
  syncFrame(frame);
  focusForKeyboard(focusTargetAt(table, state.focusPos));
}

function clearNativeSelection(): void {
  window.getSelection()?.removeAllRanges();
}

function exitSelectMode(frame: HTMLElement): void {
  const table = frame.querySelector("table");
  const state = getState(frame);
  clearState(state);
  frame.removeAttribute("data-selecting");
  if (table !== null) unmountRail(table);
  if (activeFrame === frame) activeFrame = null;
  if (drag?.frame === frame) {
    drag = null;
    clearClickSuppression();
  }
  syncFrame(frame);
  const viewport = frame.querySelector<HTMLElement>(".doco-table");
  if (viewport !== null) syncViewportScrollable(viewport);
}

function toggleSelectMode(frame: HTMLElement, focusGrid = false): void {
  if (frame.hasAttribute("data-selecting")) {
    exitSelectMode(frame);
    return;
  }
  // Keep at most one active table selection on the page so Escape and Ctrl/Cmd+C
  // are always unambiguous.
  if (activeFrame !== null && activeFrame !== frame && activeFrame.isConnected) {
    exitSelectMode(activeFrame);
  }
  const table = frame.querySelector("table");
  if (table === null) return;
  clearNativeSelection();
  const state = getState(frame);
  state.focusPos = { row: 0, col: 0 };
  frame.setAttribute("data-selecting", "");
  mountRail(table);
  activeFrame = frame;
  syncFrame(frame);
  const viewport = frame.querySelector<HTMLElement>(".doco-table");
  if (viewport !== null) syncViewportScrollable(viewport);
  if (focusGrid) {
    focusForKeyboard(focusTargetAt(table, state.focusPos));
  } else {
    frame.querySelector<HTMLButtonElement>("[data-table-select]")?.focus({ preventScroll: true });
  }
}

function applyCellPick(
  frame: HTMLElement,
  table: HTMLTableElement,
  location: CellLocation,
  shift: boolean,
  toggle: boolean,
  focusPicked = false,
): void {
  const state = getState(frame);
  const { bodyRows, colCount } = readTableGrid(table);
  if (bodyRows.length === 0 || colCount === 0) return;

  clearNativeSelection();

  if (location.section === "corner") {
    if (state.selection.size === bodyRows.length * colCount) {
      clearState(state);
    } else {
      state.selection = selectAll(bodyRows.length, colCount);
      state.anchor = { row: 0, col: 0 };
      state.anchorRow = 0;
      state.anchorCol = 0;
    }
  } else if (location.section === "row") {
    if (shift && state.anchorRow !== null) {
      state.selection = selectRowRange(state.anchorRow, location.row, colCount);
    } else if (toggle) {
      state.selection = toggleRow(state.selection, location.row, colCount);
      state.anchorRow = location.row;
    } else {
      state.selection = selectRow(location.row, colCount);
      state.anchorRow = location.row;
    }
    state.anchor = { row: location.row, col: 0 };
    state.anchorCol = null;
  } else if (location.section === "head") {
    if (shift && state.anchorCol !== null) {
      state.selection = selectColumnRange(state.anchorCol, location.col, bodyRows.length);
    } else if (toggle) {
      state.selection = toggleColumn(state.selection, location.col, bodyRows.length);
      state.anchorCol = location.col;
    } else {
      state.selection = selectColumn(location.col, bodyRows.length);
      state.anchorCol = location.col;
    }
    state.anchor = { row: 0, col: location.col };
    state.anchorRow = null;
  } else {
    const coord: CellCoord = { row: location.row, col: location.col };
    if (shift && state.anchor !== null) {
      state.selection = selectRect(state.anchor, coord);
    } else if (toggle) {
      state.selection = toggleCell(state.selection, coord.row, coord.col);
      state.anchor = coord;
    } else {
      state.selection = selectCell(coord.row, coord.col);
      state.anchor = coord;
    }
    state.anchorCol = coord.col;
    state.anchorRow = coord.row;
  }

  state.focusPos = locationToGridPos(location);
  activeFrame = frame;
  syncFrame(frame);
  if (focusPicked) {
    focusTargetAt(table, state.focusPos)?.focus({ preventScroll: true });
  }
}

function copyFrame(frame: HTMLElement): void {
  const table = frame.querySelector("table");
  if (table === null) return;
  const state = getState(frame);
  const { headers, rows, markdownHeaders, markdownRows, alignments } = readTableData(table);
  const colCount = Math.max(headers.length, ...rows.map((row) => row.length), 0);
  const validSelection =
    state.selection.size > 0 && hasSelectedCell(state.selection, rows.length, colCount);

  if (!validSelection && headers.length === 0 && rows.length === 0) return;

  const text = formatTableSelection(headers, rows, state.selection, {
    alignments,
    markdownHeaders,
    markdownRows,
  });
  if (!validSelection && text.length === 0) return;

  try {
    void navigator.clipboard.writeText(text).then(
      () => {
        const existing = copyTimers.get(frame);
        if (existing !== undefined) window.clearTimeout(existing);
        frame.setAttribute("data-copied", "");
        const timer = window.setTimeout(() => {
          frame.removeAttribute("data-copied");
          copyTimers.delete(frame);
        }, 1500);
        copyTimers.set(frame, timer);
      },
      () => {
        toast.error(m.doco_inline_copy_failed_toast());
      },
    );
  } catch {
    toast.error(m.doco_inline_copy_failed_toast());
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function isFrameVisible(frame: HTMLElement): boolean {
  return frame.getClientRects().length > 0;
}

function isTouchClick(event: MouseEvent): boolean {
  if (event.detail === 0) return false;
  if ("pointerType" in event && typeof event.pointerType === "string" && event.pointerType !== "") {
    return event.pointerType === "touch";
  }
  return lastPointerType === "touch";
}

function onDragStart(event: Event): void {
  if (!(event.target instanceof Element)) return;
  if (event.target.closest(".doco-table-frame[data-selecting]") !== null) {
    event.preventDefault();
  }
}

function onWindowBlur(): void {
  drag = null;
  clearClickSuppression();
}

function onPointerDown(event: PointerEvent): void {
  lastPointerType = event.pointerType;
  // Only start drag-selection for mouse/pen primary clicks; touch gestures stay
  // free for horizontal scrolling and tap-toggle via the click handler.
  if (event.button !== 0 || event.pointerType === "touch") return;
  if (!(event.target instanceof Element)) return;
  const cell = event.target.closest<HTMLTableCellElement>("td, th");
  if (cell === null) return;
  const frame = cell.closest<HTMLElement>(".doco-table-frame[data-selecting]");
  if (frame === null) return;
  const table = frame.querySelector("table");
  if (table === null) return;
  const location = locateCell(table, cell);
  if (location === null) return;

  const toggle = event.ctrlKey || event.metaKey;
  applyCellPick(frame, table, location, event.shiftKey, toggle, true);
  clearClickSuppression();
  suppressNextClick = true;
  pendingPointerId = event.pointerId;

  if (!toggle && location.section !== "corner") {
    const kind = location.section === "head" ? "col" : location.section === "row" ? "row" : "cell";
    drag = { frame, table, kind, pointerId: event.pointerId, lastCell: cell };
  }
}

function onPointerMove(event: PointerEvent): void {
  // Clear stuck drags or click suppression if pointerup was lost outside the
  // window or over an iframe (including non-drag Ctrl/Cmd+click or corner picks).
  if (
    (drag?.pointerId === event.pointerId || pendingPointerId === event.pointerId) &&
    (event.buttons & 1) === 0
  ) {
    if (drag?.pointerId === event.pointerId) drag = null;
    clearClickSuppression();
    return;
  }
  if (drag?.pointerId !== event.pointerId) return;
  const hit =
    typeof document.elementFromPoint === "function"
      ? document.elementFromPoint(event.clientX, event.clientY)
      : null;
  if (hit === null) return;
  const cell = hit.closest<HTMLTableCellElement>("td, th");
  if (cell === null || cell === drag.lastCell) return;
  const location = locateCell(drag.table, cell);
  if (location === null) return;

  drag.lastCell = cell;
  const state = getState(drag.frame);
  const { bodyRows, colCount } = readTableGrid(drag.table);
  if (drag.kind === "col" && state.anchorCol !== null) {
    if (location.section === "head" || location.section === "body") {
      state.selection = selectColumnRange(state.anchorCol, location.col, bodyRows.length);
      state.focusPos = { row: -1, col: location.col };
      syncFrame(drag.frame);
    }
  } else if (drag.kind === "row" && state.anchorRow !== null) {
    if (location.section === "row" || location.section === "body") {
      state.selection = selectRowRange(state.anchorRow, location.row, colCount);
      state.focusPos = { row: location.row, col: -1 };
      syncFrame(drag.frame);
    }
  } else if (drag.kind === "cell" && location.section === "body" && state.anchor !== null) {
    state.selection = selectRect(state.anchor, { row: location.row, col: location.col });
    state.focusPos = { row: location.row, col: location.col };
    syncFrame(drag.frame);
  }
}

function onPointerEnd(event: PointerEvent): void {
  if (drag?.pointerId === event.pointerId) {
    const finished = drag;
    drag = null;
    const active = document.activeElement;
    if (active !== null && finished.frame.contains(active)) {
      const state = getState(finished.frame);
      focusTargetAt(finished.table, state.focusPos)?.focus({ preventScroll: true });
    }
  }
  if (suppressNextClick && pendingPointerId === event.pointerId && suppressResetTimer === null) {
    // Clear after the synchronous click dispatch in case the pointer was
    // released outside the table and no click event fires.
    suppressResetTimer = window.setTimeout(() => {
      suppressResetTimer = null;
      clearClickSuppression();
    }, 0);
  }
}

// Capture-phase click handler intercepts clicks inside a table in selection mode
// so links, swatches, and annotation badges inside cells do not trigger while
// picking cells. Touch taps toggle cumulatively since mobile has no Ctrl/Cmd.
function onClickCapture(event: MouseEvent): void {
  if (!(event.target instanceof Element)) return;
  const cell = event.target.closest<HTMLTableCellElement>("td, th");
  if (cell === null) return;
  const frame = cell.closest<HTMLElement>(".doco-table-frame[data-selecting]");
  if (frame === null) return;
  const table = frame.querySelector("table");
  if (table === null) return;
  const location = locateCell(table, cell);
  if (location === null) return;

  event.preventDefault();
  event.stopPropagation();

  const touch = isTouchClick(event);
  const synthetic = event.detail === 0;
  if (suppressNextClick) {
    clearClickSuppression();
    if (!touch && !synthetic) {
      // Re-assert focus on the picked target in case WebKit/macOS Firefox
      // cleared button focus during mousedown's default action.
      const state = getState(frame);
      focusTargetAt(table, state.focusPos)?.focus({ preventScroll: true });
      return;
    }
  }

  const toggle = event.ctrlKey || event.metaKey || touch;
  applyCellPick(frame, table, location, event.shiftKey, toggle, true);
}

function onClick(event: MouseEvent): void {
  if (!(event.target instanceof Element)) return;

  const selectBtn = event.target.closest("[data-table-select]");
  if (selectBtn !== null) {
    const frame = selectBtn.closest<HTMLElement>(".doco-table-frame");
    if (frame !== null) toggleSelectMode(frame, event.detail === 0);
    return;
  }

  const copyBtn = event.target.closest("[data-table-copy]");
  if (copyBtn !== null) {
    const frame = copyBtn.closest<HTMLElement>(".doco-table-frame");
    if (frame !== null) copyFrame(frame);
  }
}

function onDblClick(event: MouseEvent): void {
  // Touch users have the row rail for 1-tap row picks; don't let rapid
  // tap-to-deselect on a cell accidentally select the whole row.
  if (lastPointerType === "touch") return;
  if (!(event.target instanceof Element)) return;
  const cell = event.target.closest<HTMLTableCellElement>("td");
  if (cell === null) return;
  const frame = cell.closest<HTMLElement>(".doco-table-frame[data-selecting]");
  if (frame === null) return;
  const table = frame.querySelector("table");
  if (table === null) return;
  const location = locateCell(table, cell);
  if (location?.section !== "body") return;

  event.preventDefault();
  applyCellPick(
    frame,
    table,
    { section: "row", row: location.row },
    event.shiftKey,
    event.ctrlKey || event.metaKey,
    true,
  );
}

function moveFocusByArrow(
  frame: HTMLElement,
  table: HTMLTableElement,
  dRow: number,
  dCol: number,
  shift: boolean,
): void {
  const state = getState(frame);
  const { headerRow, bodyRows, colCount } = readTableGrid(table);
  if (bodyRows.length === 0 || colCount === 0) return;

  // Derive the origin from document.activeElement when focus moved via Tab to
  // an interactive child (e.g. a link) inside another cell.
  const activeCell =
    document.activeElement instanceof Element
      ? document.activeElement.closest<HTMLTableCellElement>("td, th")
      : null;
  const activeLoc = activeCell !== null ? locateCell(table, activeCell) : null;
  const prev = activeLoc !== null ? locationToGridPos(activeLoc) : state.focusPos;
  if (prev.row !== state.focusPos.row || prev.col !== state.focusPos.col) {
    state.anchor = prev.row >= 0 && prev.col >= 0 ? { row: prev.row, col: prev.col } : null;
    state.anchorRow = prev.row >= 0 ? prev.row : null;
    state.anchorCol = prev.col >= 0 ? prev.col : null;
  }

  const next = clampGridPos(
    { row: prev.row + dRow, col: prev.col + dCol },
    headerRow !== null,
    bodyRows.length,
    colCount,
  );
  if (next.row === prev.row && next.col === prev.col) return;

  if (shift) {
    if (next.row >= 0 && next.col >= 0) {
      state.anchor ??= {
        row: Math.max(0, prev.row),
        col: Math.max(0, prev.col),
      };
      state.selection = selectRect(state.anchor, { row: next.row, col: next.col });
      state.anchorRow = state.anchor.row;
      state.anchorCol = state.anchor.col;
    } else if (next.row === -1 && next.col >= 0) {
      state.anchorCol ??= Math.max(0, prev.col);
      state.selection = selectColumnRange(state.anchorCol, next.col, bodyRows.length);
    } else if (next.row >= 0 && next.col === -1) {
      state.anchorRow ??= Math.max(0, prev.row);
      state.selection = selectRowRange(state.anchorRow, next.row, colCount);
    }
    clearNativeSelection();
  } else {
    state.anchor = next.row >= 0 && next.col >= 0 ? { row: next.row, col: next.col } : null;
    state.anchorRow = next.row >= 0 ? next.row : null;
    state.anchorCol = next.col >= 0 ? next.col : null;
  }

  focusGridPos(frame, table, next);
}

function onKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented) return;
  if (!activeFrame?.isConnected || !activeFrame.hasAttribute("data-selecting")) {
    activeFrame = null;
    return;
  }
  if (!isFrameVisible(activeFrame)) return;
  if (isEditableTarget(event.target)) return;

  const active = document.activeElement;
  if (active === null || !activeFrame.contains(active)) return;

  if (event.key === "Escape") {
    event.preventDefault();
    const selectBtn = activeFrame.querySelector<HTMLButtonElement>("[data-table-select]");
    exitSelectMode(activeFrame);
    focusForKeyboard(selectBtn);
    return;
  }

  if (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "c"
  ) {
    const nativeSelection = window.getSelection();
    if (nativeSelection !== null && !nativeSelection.isCollapsed) return;
    const state = getState(activeFrame);
    if (state.selection.size === 0) return;
    event.preventDefault();
    copyFrame(activeFrame);
    return;
  }

  const table = activeFrame.querySelector("table");
  if (!table?.contains(active)) return;

  if (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "a"
  ) {
    const { bodyRows, colCount } = readTableGrid(table);
    if (bodyRows.length === 0 || colCount === 0) return;
    event.preventDefault();
    clearNativeSelection();
    const state = getState(activeFrame);
    state.selection = selectAll(bodyRows.length, colCount);
    state.anchor = { row: 0, col: 0 };
    state.anchorRow = 0;
    state.anchorCol = 0;
    syncFrame(activeFrame);
    return;
  }

  if (event.key === "ArrowUp") {
    event.preventDefault();
    moveFocusByArrow(activeFrame, table, -1, 0, event.shiftKey);
    return;
  }
  if (event.key === "ArrowDown") {
    event.preventDefault();
    moveFocusByArrow(activeFrame, table, 1, 0, event.shiftKey);
    return;
  }
  if (event.key === "ArrowLeft") {
    event.preventDefault();
    moveFocusByArrow(activeFrame, table, 0, -1, event.shiftKey);
    return;
  }
  if (event.key === "ArrowRight") {
    event.preventDefault();
    moveFocusByArrow(activeFrame, table, 0, 1, event.shiftKey);
  }
}

// Intercept Enter/Space inside a selecting table in capture phase so earlier
// bubble-phase document listeners (e.g. copyable inline code) cannot steal
// cell-selection keys while Escape remains in bubble phase for popovers.
function onKeydownCapture(event: KeyboardEvent): void {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (event.defaultPrevented) return;
  if (!activeFrame?.isConnected || !activeFrame.hasAttribute("data-selecting")) {
    activeFrame = null;
    return;
  }
  if (!isFrameVisible(activeFrame)) return;
  if (isEditableTarget(event.target)) return;

  const active = document.activeElement;
  if (active === null || !activeFrame.contains(active)) return;
  const table = activeFrame.querySelector("table");
  if (!table?.contains(active)) return;

  const cell = active.closest<HTMLTableCellElement>("td, th");
  if (cell === null) return;
  const location = locateCell(table, cell);
  if (location === null) return;
  event.preventDefault();
  event.stopPropagation();
  const toggle = event.key === " " ? !event.shiftKey : event.ctrlKey || event.metaKey;
  applyCellPick(activeFrame, table, location, event.shiftKey, toggle, true);
}

/** Localizes server-rendered table action labels on mount and after client-side
 *  navigation, observes header height and scroll overflow, and drops any stale
 *  active-table reference from a previous page. */
export function enhanceTables(root: ParentNode = document): void {
  if (activeFrame !== null && !activeFrame.isConnected) {
    activeFrame = null;
    drag = null;
  }
  const observer = ensureResizeObserver();
  if (observer !== null) {
    for (const el of observedElements) {
      if (!el.isConnected) {
        observer.unobserve(el);
        observedElements.delete(el);
      }
    }
  }
  for (const frame of root.querySelectorAll<HTMLElement>(".doco-table-frame")) {
    syncFrame(frame);
    const viewport = frame.querySelector<HTMLElement>(".doco-table");
    if (viewport !== null) {
      syncViewportScrollable(viewport);
      if (observer !== null && !observedElements.has(viewport)) {
        observer.observe(viewport);
        observedElements.add(viewport);
      }
    }
    const table = frame.querySelector("table");
    if (table !== null && observer !== null && !observedElements.has(table)) {
      observer.observe(table);
      observedElements.add(table);
    }
    const thead = table?.tHead ?? null;
    if (thead !== null) {
      syncHeaderHeight(thead);
      if (observer !== null && !observedElements.has(thead)) {
        observer.observe(thead);
        observedElements.add(thead);
      }
    }
  }
}

/** Wires copy and cell/row/column selection for every rendered Markdown table. */
export function setupTables(): () => void {
  enhanceTables();
  document.addEventListener("dragstart", onDragStart);
  document.addEventListener("pointerdown", onPointerDown);
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerEnd);
  window.addEventListener("pointercancel", onPointerEnd);
  window.addEventListener("blur", onWindowBlur);
  document.addEventListener("click", onClickCapture, { capture: true });
  document.addEventListener("click", onClick);
  document.addEventListener("dblclick", onDblClick);
  document.addEventListener("keydown", onKeydownCapture, { capture: true });
  document.addEventListener("keydown", onKeydown);
  return () => {
    if (activeFrame !== null) exitSelectMode(activeFrame);
    document.removeEventListener("dragstart", onDragStart);
    document.removeEventListener("pointerdown", onPointerDown);
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerEnd);
    window.removeEventListener("pointercancel", onPointerEnd);
    window.removeEventListener("blur", onWindowBlur);
    document.removeEventListener("click", onClickCapture, { capture: true });
    document.removeEventListener("click", onClick);
    document.removeEventListener("dblclick", onDblClick);
    document.removeEventListener("keydown", onKeydownCapture, { capture: true });
    document.removeEventListener("keydown", onKeydown);
    for (const timer of copyTimers.values()) window.clearTimeout(timer);
    copyTimers.clear();
    clearClickSuppression();
    resizeObserver?.disconnect();
    resizeObserver = null;
    observedElements.clear();
    drag = null;
    activeFrame = null;
    lastPointerType = "";
  };
}
