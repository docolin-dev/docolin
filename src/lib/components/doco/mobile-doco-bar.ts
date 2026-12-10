export type SheetTab = "pango" | "contents" | "toc";
export type BarButtonKey = SheetTab | "search";
export type CloseFocusTarget = BarButtonKey | "none" | null;

// Matches Tailwind v4's `--breakpoint-lg: 64rem` so JS closure and CSS
// `lg:hidden` switch at the exact same viewport width for any root font size.
export const MOBILE_BAR_DESKTOP_QUERY = "(min-width: 64rem)";

export interface MobileBarAvailability {
  showPango: boolean;
  hasSitemap: boolean;
  hasToc: boolean;
}

export interface FocusableButtonLike {
  disabled: boolean;
  isConnected: boolean;
}

export function isSheetTabAvailable(tab: SheetTab, avail: MobileBarAvailability): boolean {
  if (tab === "pango") return avail.showPango;
  if (tab === "contents") return avail.hasSitemap;
  return avail.hasToc;
}

export function reconcileSheetState(
  activeSheet: SheetTab | null,
  renderedSheet: SheetTab | null,
  avail: MobileBarAvailability,
): { activeSheet: SheetTab | null; renderedSheet: SheetTab | null } {
  const hasAny = avail.showPango || avail.hasSitemap || avail.hasToc;
  if (!hasAny) {
    // Unmounting Sheet.Root skips onOpenChangeComplete, so clear both so
    // renderedSheet cannot be stranded non-null.
    return { activeSheet: null, renderedSheet: null };
  }
  if (activeSheet !== null && !isSheetTabAvailable(activeSheet, avail)) {
    return { activeSheet: null, renderedSheet };
  }
  return { activeSheet, renderedSheet };
}

export function transitionToggleSheet(
  activeSheet: SheetTab | null,
  renderedSheet: SheetTab | null,
  tab: SheetTab,
): {
  activeSheet: SheetTab | null;
  renderedSheet: SheetTab | null;
  closeFocusTarget: CloseFocusTarget;
  shouldResetScroll: boolean;
} {
  if (activeSheet === tab) {
    return {
      activeSheet: null,
      renderedSheet,
      closeFocusTarget: tab,
      shouldResetScroll: false,
    };
  }
  return {
    activeSheet: tab,
    renderedSheet: tab,
    closeFocusTarget: tab,
    // Always reset scroll on open or switch: reopening during the 200ms exit
    // animation reuses the still-mounted Sheet.Content DOM node.
    shouldResetScroll: true,
  };
}

export function shouldIgnoreOutsideInteraction(
  target: EventTarget | null,
  navEl: Pick<Node, "contains"> | null,
  sheetContentEl: Pick<Node, "contains"> | null,
): boolean {
  if (typeof Node === "undefined" || !(target instanceof Node)) return false;
  // Ignore bar taps (handled by the bar buttons themselves) and taps inside
  // the sheet (guards against a canceled touch gesture on the bar leaving
  // bits-ui's one-shot document click listener armed for the next tap).
  return Boolean(navEl?.contains(target)) || Boolean(sheetContentEl?.contains(target));
}

export function resolveCloseFocusButton<T extends FocusableButtonLike>(
  target: CloseFocusTarget,
  buttons: Record<BarButtonKey, T | null>,
): { preventDefault: boolean; focusTarget: T | null } {
  if (target === null) {
    return { preventDefault: false, focusTarget: null };
  }
  if (target === "none") {
    return { preventDefault: true, focusTarget: null };
  }
  const btn = buttons[target];
  if (btn && btn.isConnected && !btn.disabled) {
    return { preventDefault: true, focusTarget: btn };
  }
  return { preventDefault: true, focusTarget: null };
}
