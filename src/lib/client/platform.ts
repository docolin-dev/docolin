// Whether the current browser is an Apple platform, used to show the right
// keyboard-shortcut modifier (⌘ vs Ctrl). Returns false during SSR (no
// navigator), so callers render the non-Mac label first and swap after
// hydration. No regex (CLAUDE.md 3.8).
export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return ua.includes("Mac") || ua.includes("iPhone") || ua.includes("iPad") || ua.includes("iPod");
}

const LADYBIRD_TOKEN = "Ladybird/";

// Extracts the Ladybird version token from `navigator.userAgent` (or a supplied
// UA string in tests). Returns null during SSR or in any non-Ladybird browser.
// Ladybird's default UA includes Chrome/Safari compatibility tokens, so checking
// for `Ladybird/` directly avoids false negatives. No regex (CLAUDE.md 3.8).
export function detectLadybirdVersion(userAgent?: string): string | null {
  const ua = userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  const start = ua.indexOf(LADYBIRD_TOKEN);
  if (start === -1) return null;
  // Require token boundary (start of string or whitespace) so arbitrary substrings never match.
  if (start > 0 && ua[start - 1] !== " ") return null;
  const versionStart = start + LADYBIRD_TOKEN.length;
  const nextSpace = ua.indexOf(" ", versionStart);
  const raw = nextSpace === -1 ? ua.slice(versionStart) : ua.slice(versionStart, nextSpace);
  return raw.trim();
}

export function isLadybirdBrowser(userAgent?: string): boolean {
  return detectLadybirdVersion(userAgent) !== null;
}
