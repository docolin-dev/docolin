// Maps a parsed markdown table into the shape LayerChart wants. Pure and
// DOM-free so it is unit-testable; the client (charts.ts) reads the <table> from
// the DOM and calls this. Convention: the first column is the x-axis category, and
// every remaining column is a series whose header cell is its label.

export interface ChartSeries {
  /** Stable data key (`s0`, `s1`, ...), independent of the header text. */
  key: string;
  /** Human label from the header cell. */
  label: string;
  /** A token from the shared --chart-1..5 palette (cycles past five series). */
  color: string;
}

export interface ChartModel {
  /** One object per row: `{ x: "Jan", s0: 186, s1: 80 }`. */
  data: Record<string, string | number>[];
  series: ChartSeries[];
}

// "1,234" -> 1234, " 12 " -> 12, "n/a" -> 0. String ops only (no regex). A
// non-numeric cell becomes 0 so one stray cell can't break the whole chart.
function parseNumber(raw: string): number {
  const cleaned = raw.split(",").join("").trim();
  if (cleaned.length === 0) return 0;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : 0;
}

/** Builds the chart model from a table's header labels and body rows. */
export function buildChartModel(headers: string[], rows: string[][]): ChartModel {
  const seriesLabels = headers.slice(1);
  const series: ChartSeries[] = seriesLabels.map((label, index) => ({
    key: `s${String(index)}`,
    label,
    color: `var(--chart-${String((index % 5) + 1)})`,
  }));
  const data = rows.map((cells) => {
    const row: Record<string, string | number> = { x: cells[0] ?? "" };
    for (const [index, member] of series.entries()) {
      row[member.key] = parseNumber(cells[index + 1] ?? "");
    }
    return row;
  });
  return { data, series };
}

export type ColumnAlign = "left" | "center" | "right" | null;

export interface TableMarkdownOptions {
  alignments?: readonly ColumnAlign[];
  /** When true, cells are already serialized as inline Markdown and only need
   *  single-line normalization instead of plain-text escaping. */
  preformatted?: boolean;
}

const MARKDOWN_CELL_ESCAPES = new Set([
  "\\",
  "|",
  "*",
  "_",
  "`",
  "[",
  "]",
  "<",
  "~",
  "$",
  "&",
  "!",
]);

/** Escapes GFM table delimiters and Markdown inline syntax in plain text so the
 *  text round-trips verbatim when pasted into a Markdown document. String ops
 *  only. Escaping `\` before `|` ensures literal `\|` emits `\\\|`, keeping GFM
 *  from splitting the row on the pipe. */
export function escapeMarkdownCellText(raw: string): string {
  let out = "";
  for (const ch of raw) {
    if (MARKDOWN_CELL_ESCAPES.has(ch)) out += "\\";
    out += ch;
  }
  return out;
}

function normalizeSingleLine(raw: string): string {
  return raw.split("\r").join(" ").split("\n").join(" ").trim();
}

function sanitizeMarkdownCell(raw: string): string {
  return escapeMarkdownCellText(normalizeSingleLine(raw));
}

function formatDividerCell(width: number, align: ColumnAlign): string {
  if (align === "left") return ":" + "-".repeat(width - 1);
  if (align === "center") return ":" + "-".repeat(width - 2) + ":";
  if (align === "right") return "-".repeat(width - 1) + ":";
  return "-".repeat(width);
}

// Fall back to compact GFM rows when padding every row to the widest column
// would expand a pathological table (e.g. one huge header + thousands of short
// rows) into tens of megabytes of spaces.
const MAX_PADDED_TABLE_CHARS = 200_000;

/** Renders header + body cells back to a GitHub-flavored Markdown table, columns
 *  padded to the widest cell so the copied text stays readable. Drives the chart's
 *  and table's "copy as Markdown" buttons. */
export function tableToMarkdown(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  options?: TableMarkdownOptions,
): string {
  const cleanCell = options?.preformatted === true ? normalizeSingleLine : sanitizeMarkdownCell;
  const cleanHeaders = headers.map(cleanCell);
  const cleanRows = rows.map((row) => row.map(cleanCell));
  // Column widths: the widest cell in each column, at least 3 (valid `---`, `:--`, `:-:`, `--:`).
  const widths = cleanHeaders.map((header, col) => {
    let max = header.length;
    for (const row of cleanRows) {
      const cell = row.at(col) ?? "";
      if (cell.length > max) max = cell.length;
    }
    return max < 3 ? 3 : max;
  });
  let totalRowWidth = 2;
  for (const width of widths) totalRowWidth += width + 3;
  const compact = totalRowWidth * (cleanRows.length + 2) > MAX_PADDED_TABLE_CHARS;

  const formatRow = compact
    ? (cells: string[]): string => {
        const cols = widths.map((_, col) => cells.at(col) ?? "");
        return `| ${cols.join(" | ")} |`;
      }
    : (cells: string[]): string => {
        const padded = widths.map((width, col) => {
          const cell = cells.at(col) ?? "";
          return cell + " ".repeat(Math.max(0, width - cell.length));
        });
        return `| ${padded.join(" | ")} |`;
      };
  const dividerCells = widths.map((width, col) =>
    formatDividerCell(compact ? 3 : width, options?.alignments?.at(col) ?? null),
  );
  const divider = `| ${dividerCells.join(" | ")} |`;
  return [formatRow(cleanHeaders), divider, ...cleanRows.map(formatRow)].join("\n");
}
