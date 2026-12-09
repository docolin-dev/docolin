import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { createMarkdownRenderer } from "./render/index.ts";

const toastErrors: string[] = [];
const toastSuccesses: string[] = [];
void mock.module("svelte-sonner", () => ({
  toast: {
    error(message: string): void {
      toastErrors.push(message);
    },
    success(message: string): void {
      toastSuccesses.push(message);
    },
  },
}));

// Note: jsdom is resolved via isomorphic-dompurify's transitive dependency so
// we avoid adding a new devDependency to package.json.
const JSDOM_SPECIFIER = "jsdom";
interface JsdomInstance {
  window: Window & typeof globalThis;
}
interface JsdomModule {
  JSDOM: new (html?: string) => JsdomInstance;
}

const { JSDOM } = (await import(JSDOM_SPECIFIER)) as JsdomModule;
const { enhanceTables, setupTables } = await import("./tables.ts");
const { setupInlineCopy } = await import("./inline-copy.ts");

const render = createMarkdownRenderer(() => Promise.resolve({ type: "root", children: [] }));

const GLOBAL_DOM_KEYS = [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLTableElement",
  "HTMLTableRowElement",
  "HTMLTableCellElement",
  "HTMLTableSectionElement",
  "HTMLButtonElement",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
  "ResizeObserver",
] as const;

let savedDescriptors: Partial<Record<(typeof GLOBAL_DOM_KEYS)[number], PropertyDescriptor>> = {};
let copiedTexts: string[] = [];
let teardown: (() => void) | null = null;
let domWindow: (Window & typeof globalThis) | null = null;

function installDom(html: string): HTMLElement {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  const win = dom.window;
  domWindow = win;
  savedDescriptors = {};
  const winRecord = win as unknown as Record<string, unknown>;
  for (const key of GLOBAL_DOM_KEYS) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    if (desc !== undefined) savedDescriptors[key] = desc;
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: winRecord[key],
    });
  }
  copiedTexts = [];
  Object.defineProperty(win.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText(text: string): Promise<void> {
        copiedTexts.push(text);
        return Promise.resolve();
      },
    },
  });
  return win.document.body;
}

function uninstallDom(): void {
  if (teardown !== null) {
    teardown();
    teardown = null;
  }
  for (const key of GLOBAL_DOM_KEYS) {
    const desc = savedDescriptors[key];
    if (desc === undefined) {
      Reflect.deleteProperty(globalThis, key);
    } else {
      Object.defineProperty(globalThis, key, desc);
    }
  }
  savedDescriptors = {};
  domWindow = null;
}

function markVisible(el: HTMLElement, visible = true): void {
  Object.defineProperty(el, "getClientRects", {
    configurable: true,
    value: () => (visible ? [{ width: 400, height: 120 }] : []),
  });
}

function setOverflow(viewport: HTMLElement, scrollWidth: number, clientWidth: number): void {
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: scrollWidth });
  Object.defineProperty(viewport, "clientWidth", { configurable: true, value: clientWidth });
}

function dispatchPointer(
  target: EventTarget,
  type: string,
  init: {
    button?: number;
    buttons?: number;
    pointerId?: number;
    pointerType?: string;
    clientX?: number;
    clientY?: number;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
  } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    buttons: init.buttons ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    shiftKey: init.shiftKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
  });
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "mouse" });
  target.dispatchEvent(event);
  return event;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  toastErrors.length = 0;
});

afterEach(() => {
  uninstallDom();
});

describe("tables client controller", () => {
  it("copies rich Markdown (code, links, emphasis, alignment, math, footnotes) that round-trips cleanly", async () => {
    const source = [
      "| Name | Link | Formula | Value | Syntax |",
      "| :--- | :---: | :---: | ---: | :--- |",
      "| `a \\| b` and `` `x` `` | [Charts](/pangos/charts) | $O(n \\log n)$ | 42[^n] | **bold** *em* ~~del~~ Array\\<string> \\*lit\\* |",
      "",
      "[^n]: Footnote text.",
    ].join("\n");
    const html = await render(source + "\n");
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    expect(frame).not.toBeNull();
    if (frame === null) return;
    markVisible(frame);

    teardown = setupTables();
    enhanceTables(body);

    const copyBtn = frame.querySelector<HTMLButtonElement>("[data-table-copy]");
    copyBtn?.click();
    await flushMicrotasks();

    expect(copiedTexts).toHaveLength(1);
    const copiedMd = copiedTexts[0];
    // Preserves column alignments in the divider row.
    const divider = copiedMd.split("\n")[1] ?? "";
    expect(divider).toContain(":--");
    expect(divider).toContain(":-");
    expect(divider).toContain("-:");
    // Preserves inline code, link URL, and clean single KaTeX formula without triplication or footnote digit.
    expect(copiedMd).toContain("`a \\| b`");
    expect(copiedMd).toContain("[Charts](/pangos/charts)");
    expect(copiedMd).toContain("$O(n \\log n)$");
    expect(copiedMd).not.toContain("O(nlog");
    expect(copiedMd).not.toContain("421");

    // Round-trip through the real renderer preserves content and alignment.
    const reparsed = await render(copiedMd + "\n");
    expect(reparsed).toContain('align="center"');
    expect(reparsed).toContain('align="right"');
    expect(reparsed).toContain("<code>a | b</code>");
    expect(reparsed).toContain("<code>`x`</code>");
    expect(reparsed).toContain('href="/pangos/charts"');
    expect(reparsed).toContain("<strong>bold</strong>");
    expect(reparsed).toContain("<em>em</em>");
    expect(reparsed).toContain("<del>del</del>");
    expect(reparsed).toContain("Array&#x3C;string>");
    expect(reparsed).toContain("*lit*");
    expect(reparsed).toContain(">42<");
  });

  it("copies single math and footnote cells as clean plain text without triplication or footnote digits", async () => {
    const source = [
      "| Formula | Value |",
      "| - | - |",
      "| $x^2$ | 42[^n] |",
      "",
      "[^n]: Footnote.",
    ].join("\n");
    const html = await render(source + "\n");
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    if (frame === null) throw new Error("missing frame");
    markVisible(frame);

    teardown = setupTables();
    enhanceTables(body);

    frame.querySelector<HTMLButtonElement>("[data-table-select]")?.click();
    const cells = frame.querySelectorAll<HTMLTableCellElement>("tbody td:not(.doco-table-rail)");

    dispatchPointer(cells[0], "pointerdown", { button: 0, buttons: 1 });
    dispatchPointer(window, "pointerup", { button: 0, buttons: 0 });
    frame.querySelector<HTMLButtonElement>("[data-table-copy]")?.click();
    await flushMicrotasks();
    expect(copiedTexts[0]).toBe("x^2");

    dispatchPointer(cells[1], "pointerdown", { button: 0, buttons: 1 });
    dispatchPointer(window, "pointerup", { button: 0, buttons: 0 });
    frame.querySelector<HTMLButtonElement>("[data-table-copy]")?.click();
    await flushMicrotasks();
    expect(copiedTexts[1]).toBe("42");
  });

  it("blocks dragstart in selection mode, uses elementFromPoint during drag, and clears stuck drags on release or blur", async () => {
    const html = await render(
      "| A | B |\n| - | - |\n| [Link](https://example.com) | Two |\n| Three | Four |\n",
    );
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    if (frame === null) throw new Error("missing frame");
    markVisible(frame);

    teardown = setupTables();
    enhanceTables(body);

    frame.querySelector<HTMLButtonElement>("[data-table-select]")?.click();
    const link = frame.querySelector<HTMLAnchorElement>("tbody a");
    const cells = frame.querySelectorAll<HTMLTableCellElement>("tbody td:not(.doco-table-rail)");
    if (link === null) throw new Error("missing link");

    // dragstart on a link inside a selecting table must be prevented.
    const dragEvent = new Event("dragstart", { bubbles: true, cancelable: true });
    link.dispatchEvent(dragEvent);
    expect(dragEvent.defaultPrevented).toBe(true);

    // Coordinate hit-testing via elementFromPoint extends drag selection.
    let hitTarget: Element | null = cells[3];
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => hitTarget,
    });

    dispatchPointer(link, "pointerdown", { button: 0, buttons: 1, pointerId: 7 });
    dispatchPointer(window, "pointermove", {
      buttons: 1,
      pointerId: 7,
      clientX: 120,
      clientY: 60,
    });
    expect(cells[0].hasAttribute("data-selected")).toBe(true);
    expect(cells[3].hasAttribute("data-selected")).toBe(true);

    // Simulate lost pointerup: pointermove with buttons === 0 clears drag instead of extending.
    hitTarget = cells[1];
    dispatchPointer(window, "pointermove", {
      buttons: 0,
      pointerId: 7,
      clientX: 80,
      clientY: 20,
    });
    // Selection stays at all 4 cells (was not shrunk back to row 0).
    expect(cells[3].hasAttribute("data-selected")).toBe(true);

    // Window blur also clears an active drag.
    dispatchPointer(cells[0], "pointerdown", { button: 0, buttons: 1, pointerId: 8 });
    window.dispatchEvent(new Event("blur"));
    hitTarget = cells[3];
    dispatchPointer(window, "pointermove", {
      buttons: 1,
      pointerId: 8,
      clientX: 120,
      clientY: 60,
    });
    expect(cells[3].hasAttribute("data-selected")).toBe(false);
  });

  it("scopes Escape and Ctrl+C to visible focused table, ignores Ctrl+Shift+C, clears stale selection, and copies empty cells", async () => {
    const html =
      '<p id="outside-text">Hello world</p><button id="outside-btn" type="button">Outside</button><input id="outside-input" />' +
      (await render("| A | B |\n| - | - |\n|  | Val |\n"));
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    const outsideBtn = body.querySelector<HTMLButtonElement>("#outside-btn");
    const outsideInput = body.querySelector<HTMLInputElement>("#outside-input");
    const outsideText = body.querySelector<HTMLElement>("#outside-text");
    if (frame === null || outsideBtn === null || outsideInput === null || outsideText === null) {
      throw new Error("missing fixture");
    }
    markVisible(frame, true);

    teardown = setupTables();
    enhanceTables(body);

    // Create a stale native selection before entering table selection mode.
    const range = document.createRange();
    range.selectNodeContents(outsideText);
    const sel = domWindow?.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    expect(sel?.isCollapsed).toBe(false);

    // Enter selection mode: stale native selection must be cleared.
    frame.querySelector<HTMLButtonElement>("[data-table-select]")?.click();
    expect(sel?.isCollapsed).toBe(true);

    const cells = frame.querySelectorAll<HTMLTableCellElement>("tbody td:not(.doco-table-rail)");
    // Pick the empty cell (0,0) and copy via Ctrl+C: must write "" and mark data-copied.
    dispatchPointer(cells[0], "pointerdown", { button: 0, buttons: 1 });
    dispatchPointer(window, "pointerup", { button: 0, buttons: 0 });
    const copyEvent = new KeyboardEvent("keydown", {
      key: "c",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    cells[0].dispatchEvent(copyEvent);
    await flushMicrotasks();
    expect(copyEvent.defaultPrevented).toBe(true);
    expect(copiedTexts).toEqual([""]);
    expect(frame.hasAttribute("data-copied")).toBe(true);

    // Ctrl+Shift+C must pass through (DevTools element inspector).
    const shiftCopy = new KeyboardEvent("keydown", {
      key: "C",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    cells[0].dispatchEvent(shiftCopy);
    expect(shiftCopy.defaultPrevented).toBe(false);
    expect(copiedTexts).toHaveLength(1);

    // Pick cell (0,1), then move focus to an outside button: neither Ctrl+C nor Escape should fire.
    dispatchPointer(cells[1], "pointerdown", { button: 0, buttons: 1 });
    dispatchPointer(window, "pointerup", { button: 0, buttons: 0 });
    outsideBtn.focus();
    const outsideCopy = new KeyboardEvent("keydown", {
      key: "c",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    outsideBtn.dispatchEvent(outsideCopy);
    expect(outsideCopy.defaultPrevented).toBe(false);
    expect(copiedTexts).toHaveLength(1);

    const outsideEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    outsideBtn.dispatchEvent(outsideEsc);
    expect(outsideEsc.defaultPrevented).toBe(false);
    expect(frame.hasAttribute("data-selecting")).toBe(true);

    // Hidden table (e.g. inactive tab) must not handle shortcuts even if still connected.
    cells[1].focus();
    markVisible(frame, false);
    const hiddenCopy = new KeyboardEvent("keydown", {
      key: "c",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    cells[1].dispatchEvent(hiddenCopy);
    expect(hiddenCopy.defaultPrevented).toBe(false);
    expect(copiedTexts).toHaveLength(1);

    // Already defaultPrevented Escape must not clear selection.
    markVisible(frame, true);
    const handledEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    handledEsc.preventDefault();
    cells[1].dispatchEvent(handledEsc);
    expect(frame.hasAttribute("data-selecting")).toBe(true);
  });

  it("supports keyboard grid navigation/selection, rail buttons, stable aria-label, and overflow-only viewport tabindex", async () => {
    const html = await render("| A | B |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n");
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    const viewport = body.querySelector<HTMLElement>(".doco-table");
    if (frame === null || viewport === null) throw new Error("missing fixture");
    markVisible(frame, true);
    setOverflow(viewport, 300, 300);

    teardown = setupTables();
    enhanceTables(body);

    // Non-overflowing viewport has no tabindex or region role.
    expect(viewport.hasAttribute("tabindex")).toBe(false);
    expect(viewport.hasAttribute("role")).toBe(false);

    // Overflowing viewport gains tabindex="0", role="region", and accessible label.
    setOverflow(viewport, 600, 300);
    enhanceTables(body);
    expect(viewport.getAttribute("tabindex")).toBe("0");
    expect(viewport.getAttribute("role")).toBe("region");
    expect(viewport.getAttribute("aria-label")).toBeTruthy();

    const selectBtn = frame.querySelector<HTMLButtonElement>("[data-table-select]");
    if (selectBtn === null) throw new Error("missing select button");
    const initialLabel = selectBtn.getAttribute("aria-label");

    // Keyboard activation (detail === 0) enters selection mode and focuses the first body cell.
    selectBtn.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }),
    );
    expect(selectBtn.getAttribute("aria-pressed")).toBe("true");
    // aria-label stays constant while aria-pressed flips.
    expect(selectBtn.getAttribute("aria-label")).toBe(initialLabel);

    // Rail row handles use <td> (not <th scope="row">) with inner <button> controls
    // and tabindex="-1" on the cell so clicking never bounces focus to <body>.
    const rowHandleCell = frame.querySelector<HTMLElement>("tbody td.doco-table-row-handle");
    const rowHandleBtn = rowHandleCell?.querySelector<HTMLButtonElement>("button");
    expect(frame.querySelectorAll("tbody th.doco-table-row-handle").length).toBe(0);
    expect(rowHandleCell?.hasAttribute("scope")).toBe(false);
    expect(rowHandleCell?.getAttribute("tabindex")).toBe("-1");
    expect(rowHandleBtn !== null).toBe(true);
    expect(rowHandleBtn?.getAttribute("aria-label")).toBe("Select row 1");
    const cornerCell = frame.querySelector<HTMLElement>("thead th.doco-table-corner");
    expect(cornerCell?.getAttribute("tabindex")).toBe("-1");

    const cells = frame.querySelectorAll<HTMLTableCellElement>("tbody td:not(.doco-table-rail)");
    expect(document.activeElement === cells[0]).toBe(true);

    // Enter selects cell (0,0); Shift+ArrowRight + Shift+ArrowDown extends selection to all 4 cells.
    cells[0].dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    expect(cells[0].hasAttribute("data-selected")).toBe(true);
    expect(cells[0].getAttribute("aria-selected")).toBe("true");

    cells[0].dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement === cells[1]).toBe(true);
    expect(cells[1].hasAttribute("data-selected")).toBe(true);

    cells[1].dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowDown",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.activeElement === cells[3]).toBe(true);
    expect(cells[2].hasAttribute("data-selected")).toBe(true);
    expect(cells[3].hasAttribute("data-selected")).toBe(true);

    // ArrowLeft twice reaches row handle 2 button; Enter selects row 2 only.
    cells[3].dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
    );
    cells[2].dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }),
    );
    const row2Btn = frame.querySelector<HTMLButtonElement>('[data-table-row-btn="1"]');
    expect(document.activeElement === row2Btn).toBe(true);
    row2Btn?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    expect(cells[0].hasAttribute("data-selected")).toBe(false);
    expect(cells[2].hasAttribute("data-selected")).toBe(true);
    expect(cells[3].hasAttribute("data-selected")).toBe(true);
    expect(row2Btn?.getAttribute("aria-pressed")).toBe("true");

    // Ctrl+A selects all cells.
    row2Btn?.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "a",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(cells[0].hasAttribute("data-selected")).toBe(true);
    expect(cells[1].hasAttribute("data-selected")).toBe(true);
    expect(cells[2].hasAttribute("data-selected")).toBe(true);
    expect(cells[3].hasAttribute("data-selected")).toBe(true);

    // Escape exits selection mode and returns focus to the Select button.
    row2Btn?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(frame.hasAttribute("data-selecting")).toBe(false);
    expect(document.activeElement === selectBtn).toBe(true);
  });

  it("scrolls focused cells on keyboard entry/arrows, resets anchor on plain arrows, and syncs focus after drag or Tab", async () => {
    const html = await render(
      [
        "| A | B | C |",
        "| - | - | - |",
        "| 00 | 01 | 02 |",
        "| 10 | [Link](https://example.test) | 12 |",
        "| 20 | 21 | 22 |",
      ].join("\n") + "\n",
    );
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    if (frame === null) throw new Error("missing frame");
    markVisible(frame, true);

    teardown = setupTables();
    enhanceTables(body);

    const cells = frame.querySelectorAll<HTMLTableCellElement>("tbody td");
    const focusCalls: { target: Element; options: FocusOptions | undefined }[] = [];
    const scrollCalls: { target: Element; arg: unknown }[] = [];
    for (const cell of cells) {
      const origFocus = cell.focus.bind(cell);
      cell.focus = (options?: FocusOptions) => {
        focusCalls.push({ target: cell, options });
        origFocus(options);
      };
      cell.scrollIntoView = (arg?: boolean | ScrollIntoViewOptions) => {
        scrollCalls.push({ target: cell, arg });
      };
    }

    // Keyboard activation of Select must focus with preventScroll and nudge via nearest scrollIntoView
    // (avoiding Chrome/WebKit's plain focus() half-viewport recentering).
    const selectBtn = frame.querySelector<HTMLButtonElement>("[data-table-select]");
    if (selectBtn === null) throw new Error("missing select button");
    const origSelectFocus = selectBtn.focus.bind(selectBtn);
    selectBtn.focus = (options?: FocusOptions) => {
      focusCalls.push({ target: selectBtn, options });
      origSelectFocus(options);
    };
    selectBtn.scrollIntoView = (arg?: boolean | ScrollIntoViewOptions) => {
      scrollCalls.push({ target: selectBtn, arg });
    };
    selectBtn.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }),
    );
    expect(focusCalls.at(-1)?.target === cells[0]).toBe(true);
    expect(focusCalls.at(-1)?.options?.preventScroll).toBe(true);
    expect(scrollCalls.at(-1)?.target === cells[0]).toBe(true);
    expect(scrollCalls.at(-1)?.arg).toEqual({ block: "nearest", inline: "nearest" });

    // Enter selects (0,0); plain arrows move to (2,1); Shift+ArrowRight must select only (2,1)..(2,2).
    cells[0].dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    cells[0].dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
    );
    cells[3].dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
    );
    cells[6].dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement === cells[7]).toBe(true);
    expect(focusCalls.at(-1)?.options?.preventScroll).toBe(true);
    expect(scrollCalls.at(-1)?.target === cells[7]).toBe(true);
    expect(scrollCalls.at(-1)?.arg).toEqual({ block: "nearest", inline: "nearest" });

    cells[7].dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(cells[0].hasAttribute("data-selected")).toBe(false);
    expect(cells[7].hasAttribute("data-selected")).toBe(true);
    expect(cells[8].hasAttribute("data-selected")).toBe(true);

    // Tabbing to a link inside (1,1) then pressing ArrowRight must move to (1,2), not relative to stale focusPos.
    const link = frame.querySelector<HTMLAnchorElement>("tbody a");
    if (link === null) throw new Error("missing link");
    link.focus();
    link.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement === cells[5]).toBe(true);

    // Mouse drag from (0,0) to (2,2) followed by pointerup must sync focus to (2,2) so Enter acts there.
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: () => cells[8],
    });
    dispatchPointer(cells[0], "pointerdown", { button: 0, buttons: 1, pointerId: 9 });
    dispatchPointer(window, "pointermove", { buttons: 1, pointerId: 9, clientX: 90, clientY: 90 });
    dispatchPointer(window, "pointerup", { button: 0, buttons: 0, pointerId: 9 });
    expect(document.activeElement === cells[8]).toBe(true);
    cells[8].dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    expect(cells[0].hasAttribute("data-selected")).toBe(false);
    expect(cells[8].hasAttribute("data-selected")).toBe(true);

    // Escape from a lower row must scroll the Select button back into view.
    cells[8].dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(document.activeElement === selectBtn).toBe(true);
    expect(scrollCalls.at(-1)?.target === selectBtn).toBe(true);
    expect(scrollCalls.at(-1)?.arg).toEqual({ block: "nearest", inline: "nearest" });
  });

  it("round-trips icons, angle autolinks, parens/empty hrefs, multiline titles, bang/entity escapes, and verbatim TeX spacing", async () => {
    const source = [
      "| Icon | Autolink | Titled | SelfAndParens | BangAndEntity | Math |",
      "| - | - | - | - | - | - |",
      '| Goes **up** :arrow-up: :check: | <https://example.test/path!> and <https://example.test/a&copy;> | [Docs](https://example.test/a\\&copy; "T \\&copy; \\"q\\" a\\|b&#10;line2") | [Release](https://example.test/release\\(v1\\)) [this page]() [www.example.test]() | \\![Docs](https://example.test/p) AT&amp;T &amp;copy; | $\\verb+a  b+$ |',
    ].join("\n");
    const html = await render(source + "\n");
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    if (frame === null) throw new Error("missing frame");
    markVisible(frame, true);

    teardown = setupTables();
    enhanceTables(body);

    frame.querySelector<HTMLButtonElement>("[data-table-copy]")?.click();
    await flushMicrotasks();
    expect(copiedTexts).toHaveLength(1);
    const copiedMd = copiedTexts[0];

    expect(copiedMd).toContain(":arrow-up:");
    expect(copiedMd).toContain(":check:");
    expect(copiedMd).toContain("$\\verb+a  b+$");
    expect(copiedMd.split("\n")).toHaveLength(3);

    const reparsed = await render(copiedMd + "\n");
    expect(reparsed).toContain('data-icon="arrow-up"');
    expect(reparsed).toContain('data-icon="check"');
    expect(reparsed).toContain('href="https://example.test/path!"');
    expect(reparsed).toContain('href="https://example.test/a&#x26;copy;"');
    expect(reparsed).toContain('title="T &#x26;copy; &#x22;q&#x22; a|b\nline2"');
    expect(reparsed).toContain('href="https://example.test/release(v1)"');
    expect(reparsed).not.toContain("%28v1%29");
    expect(reparsed).toContain(
      '<a href="" target="_blank" rel="noopener noreferrer">this page</a>',
    );
    expect(reparsed).toContain(
      '<a href="" target="_blank" rel="noopener noreferrer">www.example.test</a>',
    );
    expect(reparsed).not.toContain("<img");
    expect(reparsed).toContain('!<a href="https://example.test/p"');
    expect(reparsed).toContain("AT&#x26;T &#x26;copy;");
    expect(reparsed).not.toContain("©");
    expect(reparsed).toContain(
      '<annotation encoding="application/x-tex">\\verb+a  b+</annotation>',
    );
  });

  it("updates scroll-region attributes when table width grows via ResizeObserver or rail mount on a fixed-width viewport", async () => {
    const html = await render("| A | B |\n| - | - |\n| 1 | 2 |\n");
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    const viewport = body.querySelector<HTMLElement>(".doco-table");
    const table = body.querySelector("table");
    if (frame === null || viewport === null || table === null) throw new Error("missing fixture");
    markVisible(frame, true);
    setOverflow(viewport, 300, 300);

    const observerCallbacks: ResizeObserverCallback[] = [];
    const observed: Element[] = [];
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallbacks.push(cb);
      }
      observe(target: Element): void {
        observed.push(target);
      }
      unobserve(): void {
        /* noop */
      }
      disconnect(): void {
        /* noop */
      }
    }
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      writable: true,
      value: FakeResizeObserver,
    });

    teardown = setupTables();
    enhanceTables(body);
    expect(observed.includes(table)).toBe(true);
    expect(viewport.hasAttribute("tabindex")).toBe(false);

    // Table widens inside a fixed-width viewport (e.g. live variable or font load).
    setOverflow(viewport, 380, 300);
    const cb = observerCallbacks.at(0);
    if (cb === undefined) throw new Error("missing observer callback");
    cb([{ target: table } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    expect(viewport.getAttribute("tabindex")).toBe("0");
    expect(viewport.getAttribute("role")).toBe("region");

    // Table shrinks back to fit.
    setOverflow(viewport, 300, 300);
    cb([{ target: table } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    expect(viewport.hasAttribute("tabindex")).toBe(false);
    expect(viewport.hasAttribute("role")).toBe(false);

    // Mounting the selection rail can push scrollWidth past clientWidth immediately.
    setOverflow(viewport, 332, 300);
    const selectBtn = frame.querySelector<HTMLButtonElement>("[data-table-select]");
    selectBtn?.click();
    expect(viewport.getAttribute("tabindex")).toBe("0");
    expect(viewport.getAttribute("role")).toBe("region");

    // Exiting selection mode unmounts the rail and drops stale scroll-region attributes.
    setOverflow(viewport, 300, 300);
    selectBtn?.click();
    expect(viewport.hasAttribute("tabindex")).toBe(false);
    expect(viewport.hasAttribute("role")).toBe(false);
  });

  it("clears click suppression on blur/lost-drag (including modified picks) and lets touch or synthetic clicks through", async () => {
    const html = await render("| A | B |\n| - | - |\n| 1 | 2 |\n");
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    if (frame === null) throw new Error("missing frame");
    markVisible(frame, true);

    teardown = setupTables();
    enhanceTables(body);

    frame.querySelector<HTMLButtonElement>("[data-table-select]")?.click();
    const cells = frame.querySelectorAll<HTMLTableCellElement>("tbody td:not(.doco-table-rail)");

    // Mouse pick followed by window blur (no pointerup).
    dispatchPointer(cells[0], "pointerdown", { button: 0, buttons: 1, pointerType: "mouse" });
    expect(cells[0].hasAttribute("data-selected")).toBe(true);
    window.dispatchEvent(new Event("blur"));

    // Touch tap on second cell must toggle it instead of being swallowed.
    dispatchPointer(cells[1], "pointerdown", { button: 0, buttons: 1, pointerType: "touch" });
    const touchClick = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
    Object.defineProperty(touchClick, "pointerType", { value: "touch" });
    cells[1].dispatchEvent(touchClick);
    expect(cells[0].hasAttribute("data-selected")).toBe(true);
    expect(cells[1].hasAttribute("data-selected")).toBe(true);

    // Lost pointerup detected via pointermove with buttons === 0 also clears suppression.
    dispatchPointer(cells[0], "pointerdown", {
      button: 0,
      buttons: 1,
      pointerId: 12,
      pointerType: "mouse",
    });
    dispatchPointer(window, "pointermove", { buttons: 0, pointerId: 12, pointerType: "mouse" });
    dispatchPointer(cells[1], "pointerdown", { button: 0, buttons: 1, pointerType: "touch" });
    const touchClick2 = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
    Object.defineProperty(touchClick2, "pointerType", { value: "touch" });
    cells[1].dispatchEvent(touchClick2);
    expect(cells[1].hasAttribute("data-selected")).toBe(true);

    // Lost pointerup after Ctrl+pointerdown (which starts no drag) must clear suppression
    // on pointermove with buttons === 0, verified with a detail===1 click (no synthetic bypass).
    dispatchPointer(cells[0], "pointerdown", {
      button: 0,
      buttons: 1,
      pointerId: 14,
      pointerType: "mouse",
      ctrlKey: true,
    });
    dispatchPointer(window, "pointermove", { buttons: 0, pointerId: 14, pointerType: "mouse" });
    cells[1].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(cells[1].hasAttribute("data-selected")).toBe(true);
    expect(cells[0].hasAttribute("data-selected")).toBe(false);

    // An unrelated pointerup on a hybrid device must not cancel suppression for a held Ctrl-click.
    dispatchPointer(cells[0], "pointerdown", {
      button: 0,
      buttons: 1,
      pointerId: 16,
      pointerType: "mouse",
      ctrlKey: true,
    });
    expect(cells[0].hasAttribute("data-selected")).toBe(true);
    dispatchPointer(window, "pointerup", { pointerId: 99, pointerType: "touch" });
    await new Promise((resolve) => window.setTimeout(resolve, 10));
    cells[0].dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, ctrlKey: true }),
    );
    expect(cells[0].hasAttribute("data-selected")).toBe(true);

    // Even if a mouse pointerdown never moved or blurred, a synthetic assistive click (detail === 0)
    // on another cell must still apply instead of being swallowed.
    dispatchPointer(cells[0], "pointerdown", {
      button: 0,
      buttons: 1,
      pointerId: 15,
      pointerType: "mouse",
      ctrlKey: true,
    });
    cells[1].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }));
    expect(cells[1].hasAttribute("data-selected")).toBe(true);
    expect(cells[0].hasAttribute("data-selected")).toBe(false);

    // Simulating WebKit/Firefox clearing focus to <body> between pointerdown and click on a rail button:
    // suppressed click restores focus to the picked rail button inside activeFrame.
    const row1Btn = frame.querySelector<HTMLButtonElement>('[data-table-row-btn="0"]');
    if (row1Btn === null) throw new Error("missing row 1 button");
    dispatchPointer(row1Btn, "pointerdown", { button: 0, buttons: 1, pointerType: "mouse" });
    row1Btn.blur();
    expect(frame.contains(document.activeElement)).toBe(false);
    row1Btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(document.activeElement === row1Btn).toBe(true);
  });

  it("round-trips videos, YouTube facades, titled empty self-links, adjacent emphasis spans, and dollar-sign TeX", async () => {
    const source = [
      "| Video | YouTube | TitledSelf | AdjacentEmphasis | DollarMath |",
      "| - | - | - | - | - |",
      '| ![Demo](/demo.mp4) | ![Talk](https://youtu.be/dQw4w9WgXcQ) | [this page](<> "tooltip") [www.example.test](<> "two words") | *one*_two_ **a**__b__ | $$\\text{\\$5}$$ and $x^2$ |',
    ].join("\n");
    const html = await render(source + "\n");
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    if (frame === null) throw new Error("missing frame");
    markVisible(frame, true);

    teardown = setupTables();
    enhanceTables(body);

    frame.querySelector<HTMLButtonElement>("[data-table-copy]")?.click();
    await flushMicrotasks();
    expect(copiedTexts).toHaveLength(1);
    const copiedMd = copiedTexts[0];

    expect(copiedMd).toContain("![Demo](/demo.mp4)");
    expect(copiedMd).toContain("![Talk](https://youtu.be/dQw4w9WgXcQ)");
    expect(copiedMd).toContain('[this page](<> "tooltip")');
    expect(copiedMd).toContain('[www.example.test](<> "two words")');
    expect(copiedMd).toContain("*onetwo*");
    expect(copiedMd).toContain("**ab**");
    expect(copiedMd).toContain("$$\\text{\\$5}$$");
    expect(copiedMd).toContain("$x^2$");

    const reparsed = await render(copiedMd + "\n");
    expect(reparsed).toContain('<video src="/demo.mp4"');
    expect(reparsed).toContain('aria-label="Demo"');
    expect(reparsed).toContain('data-yt-id="dQw4w9WgXcQ"');
    expect(reparsed).toContain('aria-label="Play the YouTube video: Talk"');
    expect(reparsed).toContain(
      '<a href="" title="tooltip" target="_blank" rel="noopener noreferrer">this page</a>',
    );
    expect(reparsed).toContain(
      '<a href="" title="two words" target="_blank" rel="noopener noreferrer">www.example.test</a>',
    );
    expect(reparsed).toContain("<em>onetwo</em>");
    expect(reparsed).toContain("<strong>ab</strong>");
    expect(reparsed).toContain(
      '<annotation encoding="application/x-tex">\\text{\\$5}</annotation>',
    );
    expect(reparsed).toContain('<annotation encoding="application/x-tex">x^2</annotation>');
  });

  it("owns Enter and Space on copyable inline code inside a selecting table even when setupInlineCopy runs first", async () => {
    const html = await render("| Cmd | Status |\n| - | - |\n| `bun test`{.copy} | ok |\n");
    const body = installDom(html);
    const frame = body.querySelector<HTMLElement>(".doco-table-frame");
    if (frame === null) throw new Error("missing frame");
    markVisible(frame, true);

    const teardownInline = setupInlineCopy();
    const teardownTables = setupTables();
    teardown = () => {
      teardownTables();
      teardownInline();
    };
    enhanceTables(body);

    frame.querySelector<HTMLButtonElement>("[data-table-select]")?.click();
    const code = frame.querySelector<HTMLElement>("code.doco-copy");
    const cell = code?.closest<HTMLTableCellElement>("td") ?? null;
    if (code === null || cell === null) throw new Error("missing copyable code cell");

    toastSuccesses.length = 0;
    code.focus();
    code.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await flushMicrotasks();

    expect(cell.hasAttribute("data-selected")).toBe(true);
    expect(copiedTexts).toHaveLength(0);
    expect(toastSuccesses).toHaveLength(0);

    code.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    await flushMicrotasks();

    expect(cell.hasAttribute("data-selected")).toBe(false);
    expect(copiedTexts).toHaveLength(0);
    expect(toastSuccesses).toHaveLength(0);
  });
});
