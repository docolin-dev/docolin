// Fires a callback once a page has been *actively read* for a threshold of time:
// it accumulates only the time the tab is actually visible, pausing while the
// reader is on another tab or has the window hidden. What separates a real read
// from a bounce or a skim.

import { READ_THRESHOLD_MS } from "$lib/analytics/buckets";

export interface DwellOptions {
  /** Active-visible time required before firing. Defaults to the shared read threshold. */
  thresholdMs?: number;
  /** Called once, the moment accumulated active time crosses the threshold. */
  onThreshold: () => void;
  /** Receives cumulative active-visible time while tracking and on cleanup. */
  onProgress?: (activeMs: number) => void;
}

const DEFAULT_THRESHOLD_MS = READ_THRESHOLD_MS;
const TICK_MS = 1_000;

/**
 * Begins tracking active-visible dwell time. Returns a cleanup function; call it
 * on unmount or before starting a new track (e.g. when the reader navigates to a
 * different doco). No-op outside the browser.
 */
export function trackDwell(options: DwellOptions): () => void {
  if (typeof document === "undefined") return () => undefined;

  const threshold = options.thresholdMs ?? DEFAULT_THRESHOLD_MS;
  let accumulatedMs = 0;
  let segmentStart: number | null = null;
  let fired = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const isVisible = (): boolean => document.visibilityState === "visible";

  const resume = (): void => {
    if (segmentStart === null && isVisible()) segmentStart = Date.now();
  };

  const pause = (): void => {
    if (segmentStart !== null) {
      accumulatedMs += Date.now() - segmentStart;
      segmentStart = null;
      options.onProgress?.(accumulatedMs);
    }
  };

  const cleanup = (): void => {
    pause();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    if (timer !== null) clearInterval(timer);
    timer = null;
  };

  const check = (): void => {
    const running = segmentStart !== null ? Date.now() - segmentStart : 0;
    options.onProgress?.(accumulatedMs + running);
    if (fired) return;
    if (accumulatedMs + running >= threshold) {
      fired = true;
      options.onThreshold();
    }
  };

  function onVisibilityChange(): void {
    if (isVisible()) resume();
    else pause();
  }

  resume();
  timer = setInterval(check, TICK_MS);
  document.addEventListener("visibilitychange", onVisibilityChange);

  return cleanup;
}
