import { actions, readTimeBucket, scrollBucket, ranks } from "../stats/dimensions";
import type { ReferrerCategory } from "../stats/types";
import { TAXONOMY_ROOTS } from "../reserved-handles";
export function category(value: string, origin: string): ReferrerCategory | undefined {
  if (!value) return "direct";
  try {
    const url = new URL(value);
    if (url.origin === origin) return "direct";
    const host = url.hostname.toLowerCase();
    const match = (domains: string[]): boolean =>
      domains.some((d) => host === d || host.endsWith("." + d));
    if (
      match([
        "chatgpt.com",
        "claude.ai",
        "perplexity.ai",
        "gemini.google.com",
        "copilot.microsoft.com",
      ])
    )
      return "ai_assistant";
    if (
      match([
        "google.com",
        "google.de",
        "google.fr",
        "google.co.uk",
        "bing.com",
        "duckduckgo.com",
        "search.yahoo.com",
        "brave.com",
        "ecosia.org",
      ])
    )
      return "search";
    if (
      match([
        "reddit.com",
        "x.com",
        "twitter.com",
        "linkedin.com",
        "facebook.com",
        "news.ycombinator.com",
        "bsky.app",
      ])
    )
      return "social";
    if (match(["github.com", "codeberg.org", "gitlab.com", "bitbucket.org"])) return "code_host";
    return "other_site";
  } catch {
    return undefined;
  }
}
function send(events: unknown[]): void {
  try {
    if (
      !events.length ||
      document.querySelector('meta[name="referrer"]')?.getAttribute("content") !== "strict-origin"
    )
      return;
    const body = JSON.stringify(events);
    if (!navigator.sendBeacon("/api/e", body))
      void fetch("/api/e", {
        method: "POST",
        body,
        keepalive: true,
        credentials: "omit",
        referrerPolicy: "strict-origin",
      }).catch(() => undefined);
  } catch {
    /* Blocked telemetry must not affect navigation. */
  }
}
interface Visit {
  token: string;
  path: string;
  measure(): void;
  update(): void;
  leave(stop: boolean): void;
  action(action: string): void;
  flush(): void;
}
interface Monitor {
  navigate(token: string | null, path: string, initial?: boolean): void;
  before(path?: string): void;
  destroy(): void;
}
// Only the toolbar implements alternate gestures. In the menu, a modified
// click still follows the link or selects the ordinary copy command.
export function readerActionForClick(
  event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey">,
  { readerAction, readerAlternate }: DOMStringMap,
  isLink: boolean,
): (typeof actions)[number] | undefined {
  const middle = event.button === 1;
  if (!readerAction || (middle && !isLink && !readerAlternate)) return;
  const modified = middle || event.metaKey || event.ctrlKey;
  const action = modified && readerAlternate ? readerAlternate : readerAction;
  return actions.find((a) => a === action);
}

export function install(): Monitor {
  const scope = new AbortController(),
    options = { signal: scope.signal };
  let visit: ReturnType<typeof start> | undefined;
  function start(token: string, path: string, initial: boolean): Visit {
    const queue: unknown[] = [];
    let visible: number | null = null,
      elapsed = 0,
      read = false,
      left = false,
      depth = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = (): void => {
      send(queue.splice(0));
    };
    const measure = (): void => {
      const length = document.documentElement.scrollHeight - innerHeight;
      depth = Math.max(depth, length <= 0 ? 1 : scrollY / length);
    };
    const update = (): void => {
      clearTimeout(timer);
      const now = performance.now();
      if (visible !== null) elapsed += now - visible;
      visible = document.visibilityState === "visible" ? now : null;
      if (elapsed >= 20000 && !read) {
        queue.push({ type: "read", token });
        read = true;
      }
      if (!read && visible !== null) timer = setTimeout(update, 20000 - elapsed);
    };
    function leave(stop: boolean): void {
      update();
      if (!left) {
        measure();
        queue.push({
          type: "leave",
          token,
          scroll: scrollBucket(depth),
          time: readTimeBucket(elapsed),
        });
        left = true;
      }
      flush();
      if (stop) clearTimeout(timer);
    }
    send([
      {
        type: "view",
        token,
        referrer: initial ? category(document.referrer, location.origin) : undefined,
      },
    ]);
    update();
    return {
      token,
      path,
      update,
      measure,
      leave,
      flush,
      action(action: string) {
        queue.push({ type: "action", token, action });
        if (queue.length >= 10) flush();
      },
    };
  }
  let pending: AbortController | undefined;
  function navigate(token: string | null, path: string, initial = false): void {
    pending?.abort();
    if (visit?.token === token && visit.path === path) return;
    visit?.leave(true);
    visit = undefined;
    if (!token) return;
    if ((document as Document & { prerendering?: boolean }).prerendering) {
      pending = new AbortController();
      document.addEventListener(
        "prerenderingchange",
        () => {
          navigate(token, path, initial);
        },
        {
          once: true,
          signal: pending.signal,
        },
      );
    } else visit = start(token, path, initial);
  }
  window.addEventListener(
    "pageshow",
    (e) => {
      if (e.persisted && visit) {
        const { token, path } = visit;
        visit.leave(true);
        visit = start(token, path, false);
      }
    },
    options,
  );
  window.addEventListener("pagehide", () => visit?.leave(true), options);
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState === "visible") visit?.update();
      else visit?.leave(false);
    },
    options,
  );
  window.addEventListener("scroll", () => visit?.measure(), { ...options, passive: true });
  function click(event: MouseEvent): void {
    if (!(event.target instanceof Element)) return;
    const primary = event.type === "click" && event.button === 0;
    if (!primary && !(event.type === "auxclick" && event.button === 1)) return;
    if (primary && event.target.closest("[data-code-copy]")) visit?.action("code_copy");
    if (primary && event.target.closest("[data-chart-copy]")) visit?.action("chart_copy");
    const el = event.target.closest<HTMLElement>("[data-reader-action],[data-search-token]");
    if (!el) return;
    const { searchToken, rank } = el.dataset;
    const isLink = event.target.closest("a[href]") !== null;
    if (searchToken && isLink) reportClick(searchToken, Number(rank));
    const action = readerActionForClick(event, el.dataset, isLink);
    if (action) visit?.action(action);
  }
  document.addEventListener("click", click, { ...options, capture: true });
  document.addEventListener("auxclick", click, { ...options, capture: true });
  return {
    navigate,
    before(path?: string) {
      if (visit && path !== visit.path) visit.leave(false);
      else visit?.flush();
    },
    destroy() {
      scope.abort();
      pending?.abort();
      visit?.leave(true);
    },
  };
}
export function reportClick(token: string, index: number): void {
  send([
    {
      type: "search_click",
      token,
      rank: ranks[index < 5 ? index : index < 10 ? 5 : index < 20 ? 6 : 7],
    },
  ]);
}
export function reportResults(
  surface: string,
  kindPath: string | null,
  zero: boolean,
  tokens: string[],
): void {
  const root = kindPath?.split("/")[0] ?? "";
  send([
    { type: "search_run", kind: TAXONOMY_ROOTS.has(root) ? root : "other", surface, zero },
    ...tokens.map((token) => ({ type: "search_impression", token })),
  ]);
}
