import { describe, it, expect } from "bun:test";
import { buildChartModel, tableToMarkdown } from "./chart-data.ts";
import { createMarkdownRenderer } from "./index.ts";

describe("buildChartModel", () => {
  it("maps the first column to x and each remaining column to a numbered series", () => {
    const model = buildChartModel(
      ["Month", "Desktop", "Mobile"],
      [
        ["Jan", "186", "80"],
        ["Feb", "305", "200"],
      ],
    );
    expect(model.series).toEqual([
      { key: "s0", label: "Desktop", color: "var(--chart-1)" },
      { key: "s1", label: "Mobile", color: "var(--chart-2)" },
    ]);
    expect(model.data).toEqual([
      { x: "Jan", s0: 186, s1: 80 },
      { x: "Feb", s0: 305, s1: 200 },
    ]);
  });

  it("strips thousands separators and treats a non-numeric cell as 0", () => {
    const model = buildChartModel(
      ["Region", "Users"],
      [
        ["EU", "1,234"],
        ["NA", "n/a"],
      ],
    );
    expect(model.data).toEqual([
      { x: "EU", s0: 1234 },
      { x: "NA", s0: 0 },
    ]);
  });

  it("cycles the five-color palette once there are more than five series", () => {
    const model = buildChartModel(["X", "a", "b", "c", "d", "e", "f"], []);
    expect(model.series.map((member) => member.color)).toEqual([
      "var(--chart-1)",
      "var(--chart-2)",
      "var(--chart-3)",
      "var(--chart-4)",
      "var(--chart-5)",
      "var(--chart-1)",
    ]);
  });
});

describe("tableToMarkdown", () => {
  const render = createMarkdownRenderer(() => Promise.resolve({ type: "root", children: [] }));

  it("renders an aligned GFM table", () => {
    const md = tableToMarkdown(
      ["Month", "Desktop"],
      [
        ["Jan", "186"],
        ["February", "2"],
      ],
    );
    const lines = md.split("\n");
    expect(lines).toHaveLength(4); // header, divider, two rows
    expect(lines[0]).toContain("Month");
    expect(lines[0]).toContain("Desktop");
    expect(lines[1]).toContain("---"); // divider row
    expect(lines[2]).toContain("Jan");
    expect(lines[3]).toContain("February");
    // Every line padded to the same width (columns line up).
    expect(new Set(lines.map((line) => line.length)).size).toBe(1);
  });

  it("pads narrow columns up to a valid divider width", () => {
    const md = tableToMarkdown(["a", "b"], [["1", "2"]]);
    expect(md.split("\n")[1]).toBe("| --- | --- |");
  });

  it("escapes pipe characters and collapses newlines in cells", () => {
    const md = tableToMarkdown(["Type", "Notes"], [["string | null", "line one\nline two"]]);
    const lines = md.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("string \\| null");
    expect(lines[2]).toContain("line one line two");
    expect(new Set(lines.map((line) => line.length)).size).toBe(1);
  });

  it("round-trips backslash-pipe, literal inline syntax, and angle brackets through GFM without dropping cells", async () => {
    const md = tableToMarkdown(
      ["Pattern", "Sentinel", "Syntax"],
      [
        ["foo\\|bar", "KEEP", "**literal** and Array<string>"],
        ["a\\\\|b", "KEEP2", "*not* $100"],
      ],
    );
    const html = await render(md + "\n");
    expect(html).toContain("<td>foo\\|bar</td>");
    expect(html).toContain("<td>KEEP</td>");
    expect(html).toContain("<td>**literal** and Array&#x3C;string></td>");
    expect(html).not.toContain("<strong>");
    expect(html).not.toContain("<em>");
    expect(html).toContain("<td>a\\\\|b</td>");
    expect(html).toContain("<td>KEEP2</td>");
    expect(html).toContain("<td>*not* $100</td>");
  });

  it("escapes literal ampersands and exclamation marks so entities and links do not mutate on paste", async () => {
    const md = tableToMarkdown(["Entity", "Bang"], [["AT&amp;T &copy;", "![alt](/img.png)"]]);
    const html = await render(md + "\n");
    expect(html).toContain("<td>AT&#x26;amp;T &#x26;copy;</td>");
    expect(html).not.toContain("©");
    expect(html).not.toContain("<img");
    expect(html).toContain("<td>![alt](/img.png)</td>");
  });

  it("emits compact GFM rows with preserved alignment when padding would exceed the character budget", () => {
    const wideHeader = "h".repeat(10_000);
    const rows = Array.from({ length: 50 }, (_, idx) => [`r${String(idx)}`, String(idx)]);
    const md = tableToMarkdown([wideHeader, "Num"], rows, {
      alignments: ["left", "right"],
    });
    const lines = md.split("\n");
    expect(lines).toHaveLength(52);
    expect(lines[1]).toBe("| :-- | --: |");
    expect(lines[2]).toBe("| r0 | 0 |");
    expect(md.length).toBeLessThan(20_000);
  });
});
