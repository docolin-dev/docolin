import type { BeaconInput } from "$lib/analytics/beacon";
import {
  BEACON_NAVIGATION_PATH,
  BEACON_PATH,
  serializeDocoMeta,
  type DocoMeta,
} from "$lib/analytics/meta";

const ENDPOINT = BEACON_PATH;
const NAVIGATION_ENDPOINT = BEACON_NAVIGATION_PATH;
const FLUSH_BATCH_SIZE = 20;

let queue: BeaconInput[] = [];
let listenersReady = false;
let currentDocoId: string | null = null;
let currentVersionId: string | null = null;
let maxScrollProgress = 0;
let activeReadMs = 0;
let engagementFlushed = false;

function sendQueue(): void {
  if (queue.length === 0 || typeof navigator === "undefined") return;
  const batch = queue;
  queue = [];
  const accepted = navigator.sendBeacon(
    ENDPOINT,
    new Blob([JSON.stringify(batch)], { type: "application/json" }),
  );
  // A refused batch goes back at the front and the OLDEST events are dropped past the cap: the
  // browser is unloading, so the newest events are the ones most likely still to be sendable.
  if (!accepted) queue = [...batch, ...queue].slice(-FLUSH_BATCH_SIZE * 2);
}

function queueEngagement(): void {
  if (currentDocoId === null || engagementFlushed) return;
  queue.push(
    { event: "scroll_depth", docoId: currentDocoId, value: maxScrollProgress },
    { event: "read_time", docoId: currentDocoId, value: activeReadMs },
  );
  engagementFlushed = true;
}

function flushPage(): void {
  queueEngagement();
  sendQueue();
}

function ensureListeners(): void {
  if (listenersReady || typeof document === "undefined") return;
  listenersReady = true;
  // Queued events go out whenever the tab is hidden, because a batch already gathered is only
  // lost by waiting. Engagement does not: scroll depth and read time are counted events with no
  // per-visit key, so a truer later value cannot replace an earlier one, and sending on every
  // hide would count one visit several times. Reading them at `pagehide` means a reader who
  // looks away and comes back is measured over the whole visit rather than frozen at the first
  // time they switched tabs. The cost is the visits where `pagehide` never fires, which is a
  // visit not measured rather than a visit measured wrongly.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") sendQueue();
  });
  window.addEventListener("pagehide", flushPage);
}

export function recordAnalytics(input: BeaconInput): void {
  ensureListeners();
  queue.push(input);
  if (queue.length >= FLUSH_BATCH_SIZE) sendQueue();
}

/** Records a completed client-side doco navigation at the edge. */
export function recordDocoNavigation(meta: DocoMeta): void {
  if (typeof navigator === "undefined") return;
  const body = serializeDocoMeta(meta);
  if (navigator.sendBeacon(NAVIGATION_ENDPOINT, body)) return;
  void fetch(NAVIGATION_ENDPOINT, {
    method: "POST",
    body,
    credentials: "same-origin",
    keepalive: true,
  });
}

export function recordDocoAnalytics(input: Omit<BeaconInput, "docoId" | "versionId">): void {
  if (currentDocoId !== null && currentVersionId !== null) {
    recordAnalytics({ ...input, docoId: currentDocoId, versionId: currentVersionId });
  }
}

/** Starts the one active doco context used by delegated markdown enhancements. */
export function startDocoAnalytics(docoId: string, versionId: string): () => void {
  ensureListeners();
  currentDocoId = docoId;
  currentVersionId = versionId;
  maxScrollProgress = 0;
  activeReadMs = 0;
  engagementFlushed = false;
  return () => {
    if (currentDocoId !== docoId || currentVersionId !== versionId) return;
    flushPage();
    currentDocoId = null;
    currentVersionId = null;
  };
}

// Both accumulators take the doco they belong to, because both are a running maximum over a
// module-global that `startDocoAnalytics` resets, and a client-side navigation interleaves the two.
// Svelte runs an effect's teardown immediately before its body, so on a move from A to B the dwell
// tracker's teardown reports A's total AFTER B's context has already reset the accumulator to
// zero. Unkeyed, that maximum survives into B: a reader who spends seven minutes on A and five
// seconds on B publishes seven minutes for B, and every doco deeper in a session inherits the
// running maximum.

export function updateAnalyticsScroll(docoId: string, progress: number): void {
  if (docoId !== currentDocoId) return;
  if (Number.isFinite(progress)) maxScrollProgress = Math.max(maxScrollProgress, progress);
}

export function updateAnalyticsReadTime(docoId: string, activeMs: number): void {
  if (docoId !== currentDocoId) return;
  if (Number.isFinite(activeMs)) activeReadMs = Math.max(activeReadMs, activeMs);
}
