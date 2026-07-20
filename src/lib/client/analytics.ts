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
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPage();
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

export function updateAnalyticsScroll(progress: number): void {
  if (Number.isFinite(progress)) maxScrollProgress = Math.max(maxScrollProgress, progress);
}

export function updateAnalyticsReadTime(activeMs: number): void {
  if (Number.isFinite(activeMs)) activeReadMs = Math.max(activeReadMs, activeMs);
}

export function flushAnalytics(): void {
  sendQueue();
}
