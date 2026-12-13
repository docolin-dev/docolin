import { expect, test } from "bun:test";
import { readerActionForClick } from "./metrics-client";

const primary = { button: 0, metaKey: false, ctrlKey: false };
const middle = { ...primary, button: 1 };

test("only toolbar controls switch actions on modified clicks", () => {
  const copy = { readerAction: "markdown_copy" };
  const edit = { readerAction: "page_edit" };
  const toolbarCopy = { ...copy, readerAlternate: "raw_view" };
  const toolbarEdit = { ...edit, readerAlternate: "source_view" };
  expect(readerActionForClick(primary, toolbarCopy, false)).toBe("markdown_copy");
  expect(readerActionForClick(primary, toolbarEdit, false)).toBe("page_edit");
  for (const click of [middle, { ...primary, metaKey: true }, { ...primary, ctrlKey: true }]) {
    expect(readerActionForClick(click, copy, false)).toBe(
      click === middle ? undefined : "markdown_copy",
    );
    expect(readerActionForClick(click, edit, true)).toBe("page_edit");
    expect(readerActionForClick(click, toolbarCopy, false)).toBe("raw_view");
    expect(readerActionForClick(click, toolbarEdit, false)).toBe("source_view");
    expect(readerActionForClick(click, { ...edit, readerAlternate: "page_edit" }, false)).toBe(
      "page_edit",
    );
  }
  expect(readerActionForClick(middle, { readerAction: "page_next" }, true)).toBe("page_next");
  expect(
    readerActionForClick(middle, { ...copy, readerAlternate: "other" }, false),
  ).toBeUndefined();
});
