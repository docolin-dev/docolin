// One search-counting path for all three website surfaces (the ⌘K palette, the homepage hero,
// and the /search page), so their numbers are comparable to each other and to MCP.
//
// Results are fetched on a short debounce, so typing "linux" renders result sets for "l", "li",
// "lin" and "linu" on the way. Counting those would report five searches where one person asked
// one question, so counting waits longer: a search counts once it settles, meaning a second of
// no typing, or the moment the reader acts on it.

import { searchEvents, type ClientSearchSurface } from "$lib/analytics/buckets";
import { recordAnalytics } from "$lib/client/analytics";

/** How long typing must pause before the current query counts as a search. */
const SETTLE_MS = 1000;

export interface SearchReporter {
  /** Call with each rendered result set. `kind` is the kind filter, or undefined for none. */
  onResults: (query: string, docoIds: readonly string[], kind?: string | null) => void;
  /** Call when the reader empties the box: the abandoned search must not count. */
  onCleared: () => void;
  /** Call when the reader opens a result, so the search that produced it counts first. */
  onClick: (docoId: string, rank: number) => void;
  /** Call when the reader leaves the results without opening one, so the search still counts. */
  onCommit: () => void;
  /** Call on teardown, so a search left on screen still counts once. */
  destroy: () => void;
}

export function createSearchReporter(surface: ClientSearchSurface): SearchReporter {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { docoIds: readonly string[]; kind: string | null | undefined } | null = null;

  // Counting clears `pending`, so a search counts once however many times this is reached:
  // the settle timer and a click on its results both call it. A later result set is a new
  // search, even if the reader typed the same words again.
  function flush(): void {
    clearTimeout(timer);
    timer = undefined;
    const current = pending;
    if (current === null) return;
    pending = null;
    for (const event of searchEvents(surface, current.kind, current.docoIds)) {
      recordAnalytics(event);
    }
  }

  function cancel(): void {
    clearTimeout(timer);
    timer = undefined;
    pending = null;
  }

  return {
    onResults(query, docoIds, kind) {
      if (query.trim().length === 0) {
        cancel();
        return;
      }
      pending = { docoIds, kind };
      clearTimeout(timer);
      timer = setTimeout(flush, SETTLE_MS);
    },
    onCleared: cancel,
    onClick(docoId, rank) {
      flush();
      recordAnalytics({ event: "search_click", surface, docoId, value: rank });
    },
    onCommit: flush,
    destroy: flush,
  };
}
