import { describe, it, expect } from "bun:test";
import {
  cellKey,
  collapseCellText,
  formatTableSelection,
  fullSelectedColumns,
  fullSelectedRows,
  parseCellKey,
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
} from "./table-select.ts";

const HEADERS = ["Provider", "Region", "Latency", "Type"];
const ROWS = [
  ["Canopy Edge", "eu-central", "14 ms", "string | null"],
  ["Boreal Net", "us-east", "22 ms", "number"],
  ["Atoll Core", "ap-south", "31 ms", "boolean"],
];

describe("cell coordinates", () => {
  it("round-trips valid keys and rejects malformed ones", () => {
    expect(parseCellKey(cellKey(2, 5))).toEqual({ row: 2, col: 5 });
    expect(parseCellKey("0:0")).toEqual({ row: 0, col: 0 });
    expect(parseCellKey("bad")).toBeNull();
    expect(parseCellKey("-1:0")).toBeNull();
    expect(parseCellKey("1:2.5")).toBeNull();
  });
});

describe("selection operations", () => {
  it("selects rectangular ranges in any drag direction", () => {
    const forward = selectRect({ row: 0, col: 1 }, { row: 2, col: 2 });
    const backward = selectRect({ row: 2, col: 2 }, { row: 0, col: 1 });
    expect(forward).toEqual(backward);
    expect(forward.size).toBe(6);
    expect(forward.has("1:2")).toBe(true);
    expect(forward.has("1:0")).toBe(false);
  });

  it("selects and toggles rows, columns, and full tables", () => {
    const col = selectColumn(1, 3);
    expect([...col]).toEqual(["0:1", "1:1", "2:1"]);

    const twoCols = selectColumnRange(2, 1, 3);
    expect(twoCols.size).toBe(6);
    expect(fullSelectedColumns(twoCols, 3, 4)).toEqual(new Set([1, 2]));
    expect(fullSelectedRows(twoCols, 3, 4)).toEqual(new Set());

    const afterToggleOff = toggleColumn(twoCols, 1, 3);
    expect(fullSelectedColumns(afterToggleOff, 3, 4)).toEqual(new Set([2]));

    const afterToggleOn = toggleColumn(afterToggleOff, 0, 3);
    expect(fullSelectedColumns(afterToggleOn, 3, 4)).toEqual(new Set([0, 2]));

    const row = selectRow(1, 4);
    expect([...row]).toEqual(["1:0", "1:1", "1:2", "1:3"]);
    expect(fullSelectedRows(row, 3, 4)).toEqual(new Set([1]));
    expect(toggleRow(row, 1, 4).size).toBe(0);

    const rowRange = selectRowRange(2, 1, 4);
    expect(rowRange.size).toBe(8);
    expect(fullSelectedRows(rowRange, 3, 4)).toEqual(new Set([1, 2]));

    const all = selectAll(3, 4);
    expect(all.size).toBe(12);
    expect(fullSelectedRows(all, 3, 4)).toEqual(new Set([0, 1, 2]));
    expect(fullSelectedColumns(all, 3, 4)).toEqual(new Set([0, 1, 2, 3]));
    expect(selectAll(0, 4).size).toBe(0);

    const single = selectCell(0, 0);
    expect(toggleCell(single, 0, 0).size).toBe(0);
    expect(toggleCell(single, 1, 1)).toEqual(new Set(["0:0", "1:1"]));
  });
});

describe("formatTableSelection", () => {
  it("copies the whole table as aligned GFM Markdown when nothing is selected", () => {
    const out = formatTableSelection(HEADERS, ROWS, new Set());
    const lines = out.split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toContain("Provider");
    expect(lines[2]).toContain("string \\| null");
    expect(new Set(lines.map((line) => line.length)).size).toBe(1);
  });

  it("copies a single cell as plain text without escaping pipes", () => {
    const out = formatTableSelection(HEADERS, ROWS, selectCell(0, 3));
    expect(out).toBe("string | null");
  });

  it("copies a single column as newline-separated plain values", () => {
    const out = formatTableSelection(HEADERS, ROWS, selectColumn(1, 3));
    expect(out).toBe("eu-central\nus-east\nap-south");
  });

  it("copies selected rows as a GFM table with column headers", () => {
    const sel = toggleRow(selectRow(0, 4), 2, 4);
    const out = formatTableSelection(HEADERS, ROWS, sel);
    const lines = out.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[2]).toContain("Canopy Edge");
    expect(lines[3]).toContain("Atoll Core");
    expect(out).not.toContain("Boreal Net");
  });

  it("copies selected columns as a GFM table with only those headers", () => {
    const sel = toggleColumn(selectColumn(0, 3), 2, 3);
    const out = formatTableSelection(HEADERS, ROWS, sel);
    const lines = out.split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe("| Provider    | Latency |");
    expect(lines[2]).toBe("| Canopy Edge | 14 ms   |");
    expect(out).not.toContain("eu-central");
  });

  it("copies a rectangular range as a GFM table with matching headers", () => {
    const sel = selectRect({ row: 1, col: 1 }, { row: 2, col: 2 });
    const out = formatTableSelection(HEADERS, ROWS, sel);
    expect(out).toBe(
      [
        "| Region   | Latency |",
        "| -------- | ------- |",
        "| us-east  | 22 ms   |",
        "| ap-south | 31 ms   |",
      ].join("\n"),
    );
  });

  it("leaves unselected cells blank in sparse multi-column selections", () => {
    const sel = toggleCell(selectCell(0, 0), 2, 2);
    const out = formatTableSelection(HEADERS, ROWS, sel);
    expect(out).toBe(
      [
        "| Provider    | Latency |",
        "| ----------- | ------- |",
        "| Canopy Edge |         |",
        "|             | 31 ms   |",
      ].join("\n"),
    );
  });

  it("handles header-only and headerless tables gracefully", () => {
    expect(formatTableSelection(["A", "B"], [], new Set())).toBe("| A   | B   |\n| --- | --- |");
    expect(formatTableSelection([], [["x", "y"]], new Set())).toBe("x\ty");
    expect(formatTableSelection([], [["x", "y"]], selectRow(0, 2))).toBe("x\ty");
  });

  it("keeps Markdown format for Select All on a one-column multi-row table while keeping single cells plain", () => {
    const oneColHeaders = ["Command"];
    const oneColRows = [["bun test"], ["bun run check"]];
    const oneColMdRows = [["`bun test`"], ["`bun run check`"]];
    const all = selectAll(2, 1);
    expect(
      formatTableSelection(oneColHeaders, oneColRows, all, {
        alignments: ["right"],
        markdownHeaders: oneColHeaders,
        markdownRows: oneColMdRows,
      }),
    ).toBe(
      [
        "| Command         |",
        "| --------------: |",
        "| `bun test`      |",
        "| `bun run check` |",
      ].join("\n"),
    );
    expect(
      formatTableSelection(oneColHeaders, oneColRows, selectCell(0, 0), {
        alignments: ["right"],
        markdownHeaders: oneColHeaders,
        markdownRows: oneColMdRows,
      }),
    ).toBe("bun test");
  });
});

describe("collapseCellText", () => {
  it("trims ends and collapses internal whitespace runs", () => {
    expect(collapseCellText("  Canopy\n\t  Edge  ")).toBe("Canopy Edge");
    expect(collapseCellText("   ")).toBe("");
  });
});
