import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  MOBILE_BAR_DESKTOP_QUERY,
  isSheetTabAvailable,
  reconcileSheetState,
  resolveCloseFocusButton,
  shouldIgnoreOutsideInteraction,
  transitionToggleSheet,
  type FocusableButtonLike,
} from "./mobile-doco-bar";

describe("MOBILE_BAR_DESKTOP_QUERY", () => {
  test("matches effective Tailwind v4 --breakpoint-lg so JS closure and lg:hidden agree at all root font sizes", () => {
    const themeCss = readFileSync(
      resolve(import.meta.dir, "../../../../node_modules/tailwindcss/theme.css"),
      "utf8",
    );
    const afterKey = themeCss.split("--breakpoint-lg:")[1] ?? "";
    const breakpointLg = afterKey.split(";")[0].trim();
    expect(breakpointLg).toBe("64rem");

    const layoutCss = readFileSync(resolve(import.meta.dir, "../../../routes/layout.css"), "utf8");
    expect(layoutCss.includes("--breakpoint-lg")).toBe(false);
    expect(MOBILE_BAR_DESKTOP_QUERY).toBe(`(min-width: ${breakpointLg})`);
  });
});

describe("transitionToggleSheet", () => {
  test("opens a tab from closed and requests scroll reset", () => {
    expect(transitionToggleSheet(null, null, "contents")).toEqual({
      activeSheet: "contents",
      renderedSheet: "contents",
      closeFocusTarget: "contents",
      shouldResetScroll: true,
    });
  });

  test("toggles active tab closed while keeping renderedSheet for exit animation", () => {
    expect(transitionToggleSheet("contents", "contents", "contents")).toEqual({
      activeSheet: null,
      renderedSheet: "contents",
      closeFocusTarget: "contents",
      shouldResetScroll: false,
    });
  });

  test("switches tabs directly, updates closeFocusTarget to new tab, and resets scroll", () => {
    expect(transitionToggleSheet("contents", "contents", "toc")).toEqual({
      activeSheet: "toc",
      renderedSheet: "toc",
      closeFocusTarget: "toc",
      shouldResetScroll: true,
    });
  });

  test("reopening a different tab mid-exit animation still resets scroll", () => {
    expect(transitionToggleSheet(null, "contents", "toc")).toEqual({
      activeSheet: "toc",
      renderedSheet: "toc",
      closeFocusTarget: "toc",
      shouldResetScroll: true,
    });
  });
});

describe("reconcileSheetState", () => {
  test("clears both activeSheet and renderedSheet when no sheet is available", () => {
    expect(
      reconcileSheetState(null, "contents", {
        showPango: false,
        hasSitemap: false,
        hasToc: false,
      }),
    ).toEqual({ activeSheet: null, renderedSheet: null });
  });

  test("closes active tab if it becomes unavailable while preserving renderedSheet for exit", () => {
    expect(
      reconcileSheetState("toc", "toc", {
        showPango: true,
        hasSitemap: false,
        hasToc: false,
      }),
    ).toEqual({ activeSheet: null, renderedSheet: "toc" });
  });

  test("keeps active tab open when still available", () => {
    const avail = { showPango: true, hasSitemap: true, hasToc: true };
    expect(isSheetTabAvailable("pango", avail)).toBe(true);
    expect(reconcileSheetState("pango", "pango", avail)).toEqual({
      activeSheet: "pango",
      renderedSheet: "pango",
    });
  });
});

describe("resolveCloseFocusButton", () => {
  const makeBtn = (
    id: string,
    opts?: Partial<FocusableButtonLike>,
  ): FocusableButtonLike & { id: string } => ({
    id,
    disabled: opts?.disabled ?? false,
    isConnected: opts?.isConnected ?? true,
  });

  test("restores focus to the currently active tab after switching tabs", () => {
    const buttons = {
      pango: makeBtn("pango"),
      contents: makeBtn("contents"),
      toc: makeBtn("toc"),
      search: makeBtn("search"),
    };
    const res = resolveCloseFocusButton("toc", buttons);
    expect(res.preventDefault).toBe(true);
    expect(res.focusTarget).toBe(buttons.toc);
  });

  test("restores focus to the Search button during sheet-to-Search handoff", () => {
    const buttons = {
      pango: makeBtn("pango"),
      contents: makeBtn("contents"),
      toc: makeBtn("toc"),
      search: makeBtn("search"),
    };
    const res = resolveCloseFocusButton("search", buttons);
    expect(res.preventDefault).toBe(true);
    expect(res.focusTarget).toBe(buttons.search);
  });

  test("suppresses focus restoration on navigation or desktop resize (none)", () => {
    const buttons = {
      pango: makeBtn("pango"),
      contents: makeBtn("contents"),
      toc: makeBtn("toc"),
      search: makeBtn("search"),
    };
    expect(resolveCloseFocusButton("none", buttons)).toEqual({
      preventDefault: true,
      focusTarget: null,
    });
  });

  test("skips disabled or detached buttons safely", () => {
    const buttons = {
      pango: makeBtn("pango", { disabled: true }),
      contents: makeBtn("contents", { isConnected: false }),
      toc: makeBtn("toc"),
      search: makeBtn("search"),
    };
    expect(resolveCloseFocusButton("pango", buttons)).toEqual({
      preventDefault: true,
      focusTarget: null,
    });
    expect(resolveCloseFocusButton("contents", buttons)).toEqual({
      preventDefault: true,
      focusTarget: null,
    });
  });
});

describe("shouldIgnoreOutsideInteraction", () => {
  test("ignores targets inside navEl or sheetContentEl and allows backdrop targets", () => {
    class FakeNode {
      contains(other: unknown): boolean {
        return other === this;
      }
    }
    const prevNode = globalThis.Node;
    // Install a minimal Node constructor for bun:test (non-DOM env).
    globalThis.Node = FakeNode as unknown as typeof Node;
    try {
      const navTarget = new FakeNode();
      const sheetTarget = new FakeNode();
      const backdropTarget = new FakeNode();

      const navEl = { contains: (n: Node | null) => n === (navTarget as unknown as Node) };
      const sheetEl = { contains: (n: Node | null) => n === (sheetTarget as unknown as Node) };

      expect(
        shouldIgnoreOutsideInteraction(navTarget as unknown as EventTarget, navEl, sheetEl),
      ).toBe(true);
      expect(
        shouldIgnoreOutsideInteraction(sheetTarget as unknown as EventTarget, navEl, sheetEl),
      ).toBe(true);
      expect(
        shouldIgnoreOutsideInteraction(backdropTarget as unknown as EventTarget, navEl, sheetEl),
      ).toBe(false);
      expect(shouldIgnoreOutsideInteraction(null, navEl, sheetEl)).toBe(false);
    } finally {
      globalThis.Node = prevNode;
    }
  });
});
