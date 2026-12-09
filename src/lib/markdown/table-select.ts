// Pure selection model and clipboard formatter for rendered Markdown tables.
// DOM-free so every range, row, column, and sparse-selection edge case is
// unit-testable; tables.ts wires this up to DOM events.

import { tableToMarkdown, type ColumnAlign } from "./render/chart-data.ts";

export interface TableFormatOptions {
  alignments?: readonly ColumnAlign[];
  markdownHeaders?: readonly string[];
  markdownRows?: readonly (readonly string[])[];
}

export interface CellCoord {
  row: number;
  col: number;
}

export function cellKey(row: number, col: number): string {
  return `${String(row)}:${String(col)}`;
}

export function parseCellKey(key: string): CellCoord | null {
  const sep = key.indexOf(":");
  if (sep === -1) return null;
  const row = Number(key.slice(0, sep));
  const col = Number(key.slice(sep + 1));
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || col < 0) return null;
  return { row, col };
}

export function selectCell(row: number, col: number): Set<string> {
  return new Set([cellKey(row, col)]);
}

export function selectRect(a: CellCoord, b: CellCoord): Set<string> {
  const out = new Set<string>();
  const rowMin = Math.min(a.row, b.row);
  const rowMax = Math.max(a.row, b.row);
  const colMin = Math.min(a.col, b.col);
  const colMax = Math.max(a.col, b.col);
  for (let r = rowMin; r <= rowMax; r += 1) {
    for (let c = colMin; c <= colMax; c += 1) {
      out.add(cellKey(r, c));
    }
  }
  return out;
}

export function selectRow(row: number, colCount: number): Set<string> {
  return selectRowRange(row, row, colCount);
}

export function selectRowRange(fromRow: number, toRow: number, colCount: number): Set<string> {
  const out = new Set<string>();
  if (colCount <= 0) return out;
  const lo = Math.min(fromRow, toRow);
  const hi = Math.max(fromRow, toRow);
  for (let r = lo; r <= hi; r += 1) {
    for (let c = 0; c < colCount; c += 1) {
      out.add(cellKey(r, c));
    }
  }
  return out;
}

export function selectColumn(col: number, rowCount: number): Set<string> {
  return selectColumnRange(col, col, rowCount);
}

export function selectColumnRange(fromCol: number, toCol: number, rowCount: number): Set<string> {
  const out = new Set<string>();
  if (rowCount <= 0) return out;
  const lo = Math.min(fromCol, toCol);
  const hi = Math.max(fromCol, toCol);
  for (let r = 0; r < rowCount; r += 1) {
    for (let c = lo; c <= hi; c += 1) {
      out.add(cellKey(r, c));
    }
  }
  return out;
}

export function toggleCell(selection: ReadonlySet<string>, row: number, col: number): Set<string> {
  const next = new Set(selection);
  const key = cellKey(row, col);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function toggleColumn(
  selection: ReadonlySet<string>,
  col: number,
  rowCount: number,
): Set<string> {
  const next = new Set(selection);
  if (rowCount <= 0) return next;
  let allSelected = true;
  for (let r = 0; r < rowCount; r += 1) {
    if (!next.has(cellKey(r, col))) {
      allSelected = false;
      break;
    }
  }
  for (let r = 0; r < rowCount; r += 1) {
    const key = cellKey(r, col);
    if (allSelected) next.delete(key);
    else next.add(key);
  }
  return next;
}

export function toggleRow(
  selection: ReadonlySet<string>,
  row: number,
  colCount: number,
): Set<string> {
  const next = new Set(selection);
  if (colCount <= 0) return next;
  let allSelected = true;
  for (let c = 0; c < colCount; c += 1) {
    if (!next.has(cellKey(row, c))) {
      allSelected = false;
      break;
    }
  }
  for (let c = 0; c < colCount; c += 1) {
    const key = cellKey(row, c);
    if (allSelected) next.delete(key);
    else next.add(key);
  }
  return next;
}

export function selectAll(rowCount: number, colCount: number): Set<string> {
  if (rowCount <= 0 || colCount <= 0) return new Set();
  return selectRowRange(0, rowCount - 1, colCount);
}

/** Returns column indices where every body row is selected, so the matching
 *  `<th>` headers highlight along with their column. */
export function fullSelectedColumns(
  selection: ReadonlySet<string>,
  rowCount: number,
  colCount: number,
): Set<number> {
  const out = new Set<number>();
  if (rowCount <= 0 || colCount <= 0 || selection.size < rowCount) return out;
  for (let c = 0; c < colCount; c += 1) {
    let full = true;
    for (let r = 0; r < rowCount; r += 1) {
      if (!selection.has(cellKey(r, c))) {
        full = false;
        break;
      }
    }
    if (full) out.add(c);
  }
  return out;
}

/** Returns row indices where every column is selected, so the matching row
 *  handle highlights along with its row. */
export function fullSelectedRows(
  selection: ReadonlySet<string>,
  rowCount: number,
  colCount: number,
): Set<number> {
  const out = new Set<number>();
  if (rowCount <= 0 || colCount <= 0 || selection.size < colCount) return out;
  for (let r = 0; r < rowCount; r += 1) {
    let full = true;
    for (let c = 0; c < colCount; c += 1) {
      if (!selection.has(cellKey(r, c))) {
        full = false;
        break;
      }
    }
    if (full) out.add(r);
  }
  return out;
}

/** Normalizes whitespace extracted from a DOM table cell without regex. */
export function collapseCellText(raw: string): string {
  let out = "";
  let pendingSpace = false;
  for (const ch of raw) {
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (out.length > 0) pendingSpace = true;
    } else {
      if (pendingSpace) {
        out += " ";
        pendingSpace = false;
      }
      out += ch;
    }
  }
  return out;
}

/** Returns true when at least one selected cell coordinate lies inside the table
 *  bounds, so copying an intentionally selected blank cell writes `""`. */
export function hasSelectedCell(
  selection: ReadonlySet<string>,
  rowCount: number,
  colCount: number,
): boolean {
  for (const key of selection) {
    const coord = parseCellKey(key);
    if (coord !== null && coord.row < rowCount && coord.col < colCount) return true;
  }
  return false;
}

/** Formats either the whole table (when selection is empty) or the active
 *  selection for the clipboard:
 *  - Whole table or 2+ selected columns: aligned GFM Markdown table.
 *  - Single cell: plain cell text.
 *  - Single column (2+ rows): newline-separated plain values. */
export function formatTableSelection(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  selection: ReadonlySet<string>,
  options?: TableFormatOptions,
): string {
  let colCount = headers.length;
  for (const row of rows) {
    if (row.length > colCount) colCount = row.length;
  }

  const usePreformatted =
    options?.markdownHeaders !== undefined && options.markdownRows !== undefined;

  if (selection.size === 0) {
    if (headers.length > 0) {
      if (usePreformatted) {
        return tableToMarkdown(options.markdownHeaders ?? [], options.markdownRows ?? [], {
          alignments: options.alignments,
          preformatted: true,
        });
      }
      return tableToMarkdown(headers, rows, { alignments: options?.alignments });
    }
    if (rows.length > 0) return rows.map((row) => row.join("\t")).join("\n");
    return "";
  }

  const rowSet = new Set<number>();
  const colSet = new Set<number>();
  for (const key of selection) {
    const coord = parseCellKey(key);
    if (coord === null) continue;
    if (coord.row < rows.length && coord.col < colCount) {
      rowSet.add(coord.row);
      colSet.add(coord.col);
    }
  }
  const selectedRows = [...rowSet].sort((a, b) => a - b);
  const selectedCols = [...colSet].sort((a, b) => a - b);
  if (selectedRows.length === 0 || selectedCols.length === 0) return "";

  const isWholeMultiCellTable =
    headers.length > 0 &&
    rows.length > 1 &&
    colCount > 0 &&
    selection.size === rows.length * colCount &&
    selectedRows.length === rows.length &&
    selectedCols.length === colCount;

  if (selectedCols.length === 1 && !isWholeMultiCellTable) {
    const col = selectedCols[0];
    return selectedRows.map((row) => rows[row]?.at(col) ?? "").join("\n");
  }

  const pickedAlignments =
    options?.alignments !== undefined
      ? selectedCols.map((col) => options.alignments?.at(col) ?? null)
      : undefined;

  if (headers.length > 0) {
    if (usePreformatted) {
      const mdHeaders = options.markdownHeaders ?? [];
      const mdRows = options.markdownRows ?? [];
      const pickedHeaders = selectedCols.map((col) => mdHeaders.at(col) ?? "");
      const pickedRows = selectedRows.map((row) =>
        selectedCols.map((col) =>
          selection.has(cellKey(row, col)) ? (mdRows[row]?.at(col) ?? "") : "",
        ),
      );
      return tableToMarkdown(pickedHeaders, pickedRows, {
        alignments: pickedAlignments,
        preformatted: true,
      });
    }
    const pickedHeaders = selectedCols.map((col) => headers.at(col) ?? "");
    const pickedRows = selectedRows.map((row) =>
      selectedCols.map((col) =>
        selection.has(cellKey(row, col)) ? (rows[row]?.at(col) ?? "") : "",
      ),
    );
    return tableToMarkdown(pickedHeaders, pickedRows, { alignments: pickedAlignments });
  }

  const pickedRows = selectedRows.map((row) =>
    selectedCols.map((col) => (selection.has(cellKey(row, col)) ? (rows[row]?.at(col) ?? "") : "")),
  );
  return pickedRows.map((row) => row.join("\t")).join("\n");
}
