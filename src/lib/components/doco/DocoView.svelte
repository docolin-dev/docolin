<script lang="ts">
  import { onMount } from "svelte";
  import { afterNavigate } from "$app/navigation";
  import { slide } from "svelte/transition";
  import { m } from "$paraglide/messages";
  import { getLocale, localizeHref } from "$paraglide/runtime";
  import AlertTriangle from "@lucide/svelte/icons/alert-triangle";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import ArrowRight from "@lucide/svelte/icons/arrow-right";
  import Copy from "@lucide/svelte/icons/copy";
  import Check from "@lucide/svelte/icons/check";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import MessagesSquare from "@lucide/svelte/icons/messages-square";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Ellipsis from "@lucide/svelte/icons/ellipsis";
  import ExternalLink from "@lucide/svelte/icons/external-link";
  import FileCode from "@lucide/svelte/icons/file-code";
  import Flag from "@lucide/svelte/icons/flag";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import PawPrint from "@lucide/svelte/icons/paw-print";
  import DocoViewerNavbar from "$lib/components/DocoViewerNavbar.svelte";
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import * as DropdownMenu from "$lib/components/ui/dropdown-menu";
  import * as Popover from "$lib/components/ui/popover";
  import ReportDialog from "$lib/components/moderation/ReportDialog.svelte";
  import RequestDeletionDialog from "$lib/components/moderation/RequestDeletionDialog.svelte";
  import PangoScoreRail from "$lib/components/doco/PangoScoreRail.svelte";
  import DocoStatsRail from "$lib/components/doco/DocoStatsRail.svelte";
  import MobileDocoBar from "$lib/components/doco/MobileDocoBar.svelte";
  import StampPrompt from "$lib/components/doco/StampPrompt.svelte";
  import { commandPalette } from "$lib/client/command-palette.svelte";
  import { forgeEditUrl, forgeName, forgeSourceUrl } from "$lib/git/edit-url";
  import { trackDwell } from "$lib/client/track-dwell";
  import {
    recordDocoAnalytics,
    startDocoAnalytics,
    updateAnalyticsReadTime,
    updateAnalyticsScroll,
  } from "$lib/client/analytics";
  import { writeClipboard } from "$lib/client/clipboard";
  import { recordSetup } from "$lib/client/setup-profile";
  import { session } from "$lib/client/session.svelte";
  import { toast } from "svelte-sonner";
  import type { ModerationTargetType } from "$lib/moderation-reasons";
  import type { DocoViewData } from "$lib/doco/viewer-data";

  let {
    data,
    rawHref,
    preview = false,
  }: {
    data: DocoViewData;
    // The canonicalized-markdown endpoint for this doco. Route-specific (the
    // live route's /raw/... path, the preview route's local source), so it is
    // passed in. Shared by the copy-markdown button and the "View raw markdown"
    // menu item so they can never disagree.
    rawHref: string;
    // Local-folder preview: the doco isn't published, so the online fetches are
    // skipped and server-record actions (stamp, report, discussions, edit and
    // view-source on the forge) are disabled or hidden.
    preview?: boolean;
  } = $props();
  const doco = $derived(data.doco);

  // The sidebar's ScrollArea viewport. The browser sometimes restores a stale
  // scroll position on this nested scroller after a reload, leaving the sidebar
  // scrolled to the middle; pin it to the top on load and on every navigation.
  let sidebarViewport = $state<HTMLElement | null>(null);
  function pinSidebarTop(): void {
    if (sidebarViewport !== null) sidebarViewport.scrollTop = 0;
    // Run again after paint to beat the browser's scroll restoration.
    requestAnimationFrame(() => {
      if (sidebarViewport !== null) sidebarViewport.scrollTop = 0;
    });
  }
  onMount(pinSidebarTop);
  afterNavigate(pinSidebarTop);

  // Discussions live under the doco URL as a sub-route (per-doco thread list).
  const discussionsHref = $derived(
    localizeHref(`/${data.org.slug}/${data.project.slug}/${doco.pathFromProjectRoot}/discussions`),
  );
  const statsHref = $derived(
    localizeHref(`/stats/${data.org.slug}/${data.project.slug}/${doco.pathFromProjectRoot}`),
  );

  // Moderation actions menu (signed-in only). Reporting is open to any signed-in
  // user; "request deletion" of this version is moderator-only, gated by a
  // per-doco capabilities fetch (the viewer HTML is cached and reader-agnostic).
  const signedIn = $derived(session.value.dbUser !== null);
  // The dev playground and the local preview have no DB row behind them, so neither may report
  // analytics or call a doco-id-keyed endpoint.
  const isLiveDoco = $derived(!data.playground && !preview);
  let canModerate = $state(false);
  let capsForDocoId = "";
  $effect(() => {
    const id = doco.id;
    if (!isLiveDoco) return;
    if (!session.loaded || session.value.dbUser === null || capsForDocoId === id) return;
    capsForDocoId = id;
    canModerate = false;
    void (async () => {
      const res = await fetch(`/api/docos/${id}/capabilities`, { credentials: "same-origin" });
      if (res.ok && doco.id === id) {
        const caps = (await res.json()) as { canModerate: boolean };
        canModerate = caps.canModerate;
      }
    })();
  });

  // Pango Score freshness. The doco HTML is long-cached, so the score baked into
  // it can be up to a day stale. Paint that value instantly, then refetch the
  // live score after hydration and update it in place. Cache-first: mutable
  // public data hydrates client-side, so a stamp/recompute never needs a page
  // purge. Re-runs on version change so navigation refreshes it.
  let liveScore = $state<number | null>(null);
  $effect(() => {
    liveScore = doco.pangoScore;
    if (!isLiveDoco) return;
    const versionId = doco.versionId;
    void (async () => {
      const res = await fetch(`/api/versions/${versionId}/pango-score`, {
        credentials: "same-origin",
      });
      if (!res.ok || doco.versionId !== versionId) return;
      const fresh = (await res.json()) as { score: number | null };
      liveScore = fresh.score;
    })();
  });

  // Open the analytics context for the served doco and version, so the reader-action beacons
  // fired below attribute to the right version. Re-arms per version (a client-side navigation
  // to another doco/version starts a fresh context); playground and preview never report.
  $effect(() => {
    const docoId = doco.id;
    const versionId = doco.versionId;
    if (!isLiveDoco) return;
    return startDocoAnalytics(docoId, versionId);
  });

  // Once this doco has been actively read past the dwell threshold, fold its applies_to tags
  // into the reader's local setup profile, so search can softly tune to their setup. Local-only
  // (see setup-profile); re-arms per version so each genuine read counts.
  $effect(() => {
    const tags = doco.appliesTo;
    // Captured, not read inside the callback: this tracker's teardown reports its total after the
    // reader has already moved on, so it has to name the doco it measured rather than whichever
    // one is current by then.
    const measuredDocoId = doco.id;
    // Reading versionId re-arms the timer when the reader navigates on to another
    // doco or version without a full page load.
    void doco.versionId;
    if (!isLiveDoco) return;
    return trackDwell({
      onThreshold: () => {
        if (tags.length > 0) recordSetup(tags);
        recordDocoAnalytics({ event: "read" });
      },
      onProgress: (activeMs) => {
        updateAnalyticsReadTime(measuredDocoId, activeMs);
      },
    });
  });

  // Moderation dialogs target the displayed version. Report is open to any
  // signed-in reader; request-deletion is gated by canModerate above.
  interface ModTarget {
    type: ModerationTargetType;
    id: string;
  }
  let reportTarget = $state<ModTarget | null>(null);
  let reportOpen = $state(false);
  let requestDeletionTarget = $state<ModTarget | null>(null);
  let requestDeletionOpen = $state(false);
  function openReport(): void {
    reportTarget = { type: "version", id: doco.versionId };
    reportOpen = true;
  }
  function openRequestDeletion(): void {
    requestDeletionTarget = { type: "version", id: doco.versionId };
    requestDeletionOpen = true;
  }
  // "Edit on GitHub" only exists for git-backed projects; native projects
  // (when shipped) have no source URL to send the user to. The viewer's
  // server load is currently git-only so gitSource.repoUrl is always
  // populated; pathInSource is nullable per the docos schema (soft-deleted
  // docos clear it), so guard against that.
  const editHref = $derived(
    !preview && data.pathInSource !== null && data.gitSource.repoUrl !== ""
      ? forgeEditUrl(data.gitSource.repoUrl, data.gitSource.defaultBranch, data.pathInSource)
      : null,
  );

  // Read-only counterpart to editHref: the original file on the forge, before
  // canonicalization, so authors can diff it against /raw/ when a render
  // surprises them. Pinned to the displayed version's commit (the branch may
  // have moved past the last sync, and pinned @version views show old
  // content); falls back to the default branch for pre-sync rows without a
  // recorded commit.
  const sourceHref = $derived(
    !preview && data.pathInSource !== null && data.gitSource.repoUrl !== ""
      ? forgeSourceUrl(
          data.gitSource.repoUrl,
          doco.commitSha !== null
            ? { commit: doco.commitSha }
            : { branch: data.gitSource.defaultBranch },
          data.pathInSource,
        )
      : null,
  );
  const sourceForgeName = $derived(forgeName(data.gitSource.repoUrl));

  // Sitemap is stored as unknown jsonb; narrow defensively for rendering.
  interface SitemapNode {
    title: string;
    url?: string;
    children?: SitemapNode[];
  }
  function asSitemapNodes(raw: unknown): SitemapNode[] {
    if (!Array.isArray(raw)) return [];
    const out: SitemapNode[] = [];
    for (const item of raw) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.title !== "string") continue;
      const node: SitemapNode = { title: entry.title };
      if (typeof entry.url === "string") node.url = entry.url;
      if (Array.isArray(entry.children)) node.children = asSitemapNodes(entry.children);
      out.push(node);
    }
    return out;
  }
  const sitemap = $derived(asSitemapNodes(doco.sitemap));

  // Sitemap "you are here" marker. Compared against the unlocalized form of
  // node.url; sitemap entries come from source authoring, not a localized
  // form, so a plain string match is the right comparison here.
  const currentPageUrl = $derived(
    `/${data.org.slug}/${data.project.slug}/${doco.pathFromProjectRoot}`,
  );

  const dateFormatter = $derived(new Intl.DateTimeFormat(getLocale(), { dateStyle: "medium" }));
  const relativeFormatter = $derived(
    new Intl.RelativeTimeFormat(getLocale(), { numeric: "auto", style: "long" }),
  );
  function relativeTime(iso: string): string {
    const target = new Date(iso).getTime();
    const now = Date.now();
    const seconds = Math.round((target - now) / 1000);
    const abs = Math.abs(seconds);
    if (abs < 60) return relativeFormatter.format(seconds, "second");
    const minutes = Math.round(seconds / 60);
    if (Math.abs(minutes) < 60) return relativeFormatter.format(minutes, "minute");
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 24) return relativeFormatter.format(hours, "hour");
    const days = Math.round(hours / 24);
    return relativeFormatter.format(days, "day");
  }

  // Kind path split into segments for the navbar breadcrumb. Last segment is
  // the current doco (rendered distinctively, non-link); earlier segments
  // are non-clickable text for now (category index pages don't exist yet).
  const kindSegments = $derived(doco.kind.split("/"));

  // English-ish list separator between author names: comma between non-final
  // pairs, "&" before the final name. 2 → "Alice & Bob"; 3 → "A, B & C".
  function authorSeparator(index: number, total: number): string {
    if (index === 0) return "";
    if (index === total - 1) return " & ";
    return ", ";
  }

  function formatTimeEstimate(min: number | null, max: number | null): string | null {
    if (min === null) return null;
    if (max === null || max === min) return formatMinutes(min);
    return `${formatMinutes(min)} - ${formatMinutes(max)}`;
  }
  function formatMinutes(total: number): string {
    if (total < 60) return `${String(total)}m`;
    const h = Math.floor(total / 60);
    const m = total % 60;
    return m === 0 ? `${String(h)}h` : `${String(h)}h ${String(m)}m`;
  }
  const timeEstimate = $derived(
    formatTimeEstimate(doco.timeEstimateMinMinutes, doco.timeEstimateMaxMinutes),
  );

  // Scroll-spy: highlight the TOC entry whose heading is currently nearest
  // the top of the viewport. Wired as $effect keyed on doco.id so the
  // observer rewires when SvelteKit navigates between [...path] docos
  // without unmounting this component.
  let activeId = $state<string | null>(null);
  // Non-reactive: tracking whether this is the first run of the spy effect
  // so we only pin during *real* navigations, not the initial mount.
  let firstSpyRun = true;
  $effect(() => {
    // Re-run when EITHER the loaded doco OR its version changes. doco.id stays
    // constant across versions of the same doco (it's the doco identity), so
    // tracking only id misses dropdown-driven version switches; the body's
    // heading nodes get replaced but the observer keeps watching the dead ones.
    // Touching versionNumber re-fires the effect on every version transition.
    void doco.id;
    void doco.versionNumber;
    if (!firstSpyRun) {
      // SvelteKit auto-scrolls to top on navigation; pin to no-section so
      // the scroll-through IO fires don't flap H3 lists open en route.
      pinUntilScrollEnd(-1);
    }
    firstSpyRun = false;
    const headings = document.querySelectorAll<HTMLElement>("article h2[id], article h3[id]");
    if (headings.length === 0) {
      activeId = null;
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            activeId = entry.target.id;
          }
        }
      },
      { rootMargin: "-80px 0px -70% 0px" },
    );
    for (const h of headings) observer.observe(h);
    activeId = headings[0].id;
    return () => {
      observer.disconnect();
    };
  });

  // Group the flat TOC into H2 sections with their H3 children. Each H3 is
  // attached to the most recent H2; H3s before any H2 are dropped (rare).
  interface TocSection {
    h2: (typeof doco.toc)[number];
    h3s: (typeof doco.toc)[number][];
  }
  const tocTree = $derived.by((): TocSection[] => {
    const sections: TocSection[] = [];
    for (const entry of doco.toc) {
      if (entry.level === 2) {
        sections.push({ h2: entry, h3s: [] });
      } else if (entry.level === 3 && sections.length > 0) {
        sections[sections.length - 1].h3s.push(entry);
      }
    }
    return sections;
  });

  // Which section contains the active heading. Drives the highlight; the
  // text styling reacts immediately so scroll-spy feels responsive.
  const activeSectionIndex = $derived.by(() => {
    if (activeId === null) return -1;
    for (let i = 0; i < tocTree.length; i++) {
      const section = tocTree[i];
      if (section.h2.id === activeId) return i;
      for (const h3 of section.h3s) {
        if (h3.id === activeId) return i;
      }
    }
    return -1;
  });

  // When the reader clicks a TOC link, the browser smooth-scrolls through
  // every section in between. Without intervention IO would briefly fire
  // for each one and the H3 lists would flap open and shut along the way.
  // Pin the expansion to the click's destination for the duration of that
  // scroll; release on `scrollend` (with a timeout fallback for browsers
  // that haven't shipped it yet).
  let pinnedSectionIndex = $state<number | null>(null);
  const expandedSectionIndex = $derived(pinnedSectionIndex ?? activeSectionIndex);

  function findSectionForId(id: string): number {
    for (let i = 0; i < tocTree.length; i++) {
      const section = tocTree[i];
      if (section.h2.id === id) return i;
      for (const h3 of section.h3s) {
        if (h3.id === id) return i;
      }
    }
    return -1;
  }

  function pinUntilScrollEnd(sectionIdx: number): void {
    pinnedSectionIndex = sectionIdx;

    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      pinnedSectionIndex = null;
      window.removeEventListener("scrollend", release);
    };
    window.addEventListener("scrollend", release, { once: true });
    // Fallback for Safari < 18 etc. 1.5s comfortably covers a full-page
    // smooth scroll.
    setTimeout(release, 1500);
  }

  function pinSectionForId(targetId: string): void {
    const sectionIdx = findSectionForId(targetId);
    if (sectionIdx === -1) return;
    pinUntilScrollEnd(sectionIdx);
  }

  // Scroll-position bar: a continuous proportional mapping. The segment's
  // top/bottom on the TOC bar correspond to the top/bottom of the viewport's
  // doc range, mapped through each heading's doc-y range to its TOC-y range.
  //
  // So as you scroll through a section, the segment slides smoothly within
  // that section's TOC row (showing how far through the section you are),
  // not snapping discretely. Crossing section boundaries advances into the
  // next TOC row's range. Reads like a true minimap.
  let tocBarEl = $state<HTMLDivElement | null>(null);
  let scrollY = $state(0);
  let viewportHeight = $state(0);
  let docHeight = $state(0);
  // Ticked when TOC layout shifts (sections expand/collapse) or window
  // resizes, so the heading map rebuilds with fresh offsetTops.
  let tocLayoutVersion = $state(0);

  // Doc-order list of heading IDs currently rendered in the TOC. H3s only
  // appear when their parent H2 section is active; collapsed sections only
  // expose their H2. Scrolling through a collapsed section's H3 content then
  // maps proportionally into the H2's single TOC row.
  const tocOrderIds = $derived.by((): string[] => {
    const ids: string[] = [];
    for (let i = 0; i < tocTree.length; i++) {
      const section = tocTree[i];
      ids.push(section.h2.id);
      // Keep this aligned with the rendered TOC (debounced expansion);
      // otherwise the headingMap looks up TOC links that aren't in the DOM
      // and the indicator misaligns.
      if (i === expandedSectionIndex) {
        for (const h3 of section.h3s) ids.push(h3.id);
      }
    }
    return ids;
  });

  onMount(() => {
    const onScroll = (): void => {
      scrollY = window.scrollY;
      docHeight = document.documentElement.scrollHeight;
    };
    const onResize = (): void => {
      scrollY = window.scrollY;
      viewportHeight = window.innerHeight;
      docHeight = document.documentElement.scrollHeight;
      // Article may have re-flowed: heading positions change.
      tocLayoutVersion += 1;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
    };
  });

  // Which doco and version the three measurements above describe. Plain `let`s, so reading them
  // here does not make this effect depend on its own writes.
  let measuredDocoId = "";
  let measuredVersionId = "";

  // A client-side navigation swaps the doco without remounting, so the listeners still hold the
  // previous page's height and offset until the reader scrolls. Re-measure the moment the doco or
  // version changes, so no reader of these three ever pairs one doco's identity with another's
  // geometry.
  $effect(() => {
    const isSwap =
      measuredDocoId.length > 0 &&
      (measuredDocoId !== doco.id || measuredVersionId !== doco.versionId);
    measuredDocoId = doco.id;
    measuredVersionId = doco.versionId;
    viewportHeight = window.innerHeight;
    docHeight = document.documentElement.scrollHeight;
    // Only a swap resets the offset, and to 0 rather than to `window.scrollY`, which SvelteKit
    // may not have reset yet: depth is a running maximum, so under-reporting corrects itself on
    // the first scroll event while over-reporting would stick for the visit. The first run must
    // NOT reset: a reload restores the reader's position before hydration and a `#hash` scrolls
    // during parse, neither followed by a scroll event, so zeroing there parks the navbar, the
    // hairline and the TOC minimap at the top of a page the reader is at the bottom of.
    scrollY = isSwap ? 0 : window.scrollY;
  });

  // Navbar floats translucent over scrolled content; at the very bottom of
  // the doc the blur becomes pointless (and visually distracting), so we
  // switch it to a solid background. 8px tolerance covers sub-pixel rounding.
  const atBottom = $derived(scrollY + viewportHeight >= docHeight - 8);

  // How far the reader has scrolled, 0..1, for the mobile bottom bar's hairline. Reuses the
  // scroll metrics already tracked for atBottom, so no extra listeners. A page with nothing to
  // scroll sits at 0: the bar measures travel, and there is none.
  const readingProgress = $derived.by(() => {
    const scrollable = docHeight - viewportHeight;
    if (scrollable <= 0) return 0;
    return Math.max(0, Math.min(1, scrollY / scrollable));
  });

  // How much of the doco the reader has actually seen, which is a different question from the
  // progress hairline. A doco shorter than the viewport is read in full without scrolling, so
  // reporting the hairline's 0 would file every short reference under the lowest depth band.
  $effect(() => {
    if (!isLiveDoco) return;
    // Keyed on the doco the GEOMETRY describes, not the one being rendered, so a stale height is
    // never filed against a new doco. `updateAnalyticsScroll` drops an id that is not the open
    // context, which covers the empty first value.
    updateAnalyticsScroll(measuredDocoId, docHeight - viewportHeight <= 0 ? 1 : readingProgress);
  });

  // Re-measure when TOC layout shifts (sections expand/collapse).
  $effect(() => {
    const el = tocBarEl;
    if (el === null) return;
    const observer = new ResizeObserver(() => {
      tocLayoutVersion += 1;
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  });

  // Approximate fixed-navbar height so viewport-top maps to the y where
  // article content actually becomes visible (not the occluded part behind
  // the navbar). Tuned visually; doesn't need to be pixel-perfect.
  const NAV_OFFSET_PX = 56;

  interface MapEntry {
    docTop: number;
    docBottom: number;
    tocTop: number;
    tocBottom: number;
  }

  // Map each currently-rendered TOC row to its corresponding article doc-y
  // range. H3s that aren't rendered (collapsed sections) get absorbed into
  // their parent H2's doc range, so scrolling through them moves the segment
  // through the H2's single TOC row.
  const headingMap = $derived.by((): MapEntry[] => {
    void tocLayoutVersion;
    const el = tocBarEl;
    if (el === null) return [];
    if (typeof document === "undefined") return [];

    const map: MapEntry[] = [];
    for (const id of tocOrderIds) {
      const articleEl = document.getElementById(id);
      const tocLink = el.querySelector<HTMLElement>(`a[href="#${CSS.escape(id)}"]`);
      if (articleEl === null || tocLink === null) continue;
      const articleTop = articleEl.getBoundingClientRect().top + window.scrollY;
      map.push({
        docTop: articleTop,
        docBottom: 0,
        tocTop: tocLink.offsetTop,
        tocBottom: tocLink.offsetTop + tocLink.offsetHeight,
      });
    }

    // Each entry's doc range extends to the next entry's start, or end of doc
    // for the last entry.
    for (let i = 0; i < map.length; i++) {
      map[i].docBottom =
        i + 1 < map.length ? map[i + 1].docTop : document.documentElement.scrollHeight;
    }
    return map;
  });

  function docYToTocY(docY: number, map: MapEntry[]): number {
    if (map.length === 0) return 0;
    if (docY <= map[0].docTop) return map[0].tocTop;
    for (const entry of map) {
      if (docY >= entry.docTop && docY <= entry.docBottom) {
        const docRange = entry.docBottom - entry.docTop;
        if (docRange === 0) return entry.tocTop;
        const fraction = (docY - entry.docTop) / docRange;
        return entry.tocTop + fraction * (entry.tocBottom - entry.tocTop);
      }
    }
    return map[map.length - 1].tocBottom;
  }

  const indicatorRange = $derived.by((): { top: number; height: number } => {
    const map = headingMap;
    if (map.length === 0) return { top: 0, height: 0 };
    const viewTop = scrollY + NAV_OFFSET_PX;
    const viewBottom = scrollY + viewportHeight;
    const top = docYToTocY(viewTop, map);
    const bottom = docYToTocY(viewBottom, map);
    return { top, height: Math.max(2, bottom - top) };
  });

  function scrollToTop(): void {
    // Pin to no-section so intermediate IO fires during the smooth scroll
    // don't flap H3 lists open along the way.
    pinUntilScrollEnd(-1);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function scrollToStampPrompt(): void {
    // Same pin-during-scroll trick as scrollToTop so the TOC H3 lists don't flap
    // open as the programmatic scroll passes through sections.
    pinUntilScrollEnd(-1);
    document
      .getElementById("stamp-prompt")
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  // Localize internal links inside the rendered markdown. The body HTML is
  // cached locale-agnostically (raw paths from the sync link rewriter), so a
  // link to another doco would otherwise drop the current locale prefix and
  // send, say, a /de/ reader to the base-locale page. Patch each internal href
  // to the active locale on the client once the body renders; re-runs when the
  // body changes on navigation.
  let bodyEl = $state<HTMLDivElement | null>(null);
  $effect(() => {
    void doco.bodyHtml;
    const el = bodyEl;
    if (el === null) return;
    for (const link of el.querySelectorAll('a[href^="/"]')) {
      const href = link.getAttribute("href");
      if (href !== null) link.setAttribute("href", localizeHref(href));
    }
  });

  // GitHub-style heading anchor click: the link navigates to (and addresses) the
  // section, and we also copy the full section URL to the clipboard and toast a
  // confirmation. Delegated on the document so keyboard activation counts too.
  $effect(() => {
    function onClick(event: MouseEvent): void {
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest(".heading-anchor");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      void writeClipboard(anchor.href)
        .then(() => {
          toast.success(m.doco_heading_copied());
        })
        .catch(() => {
          // Clipboard blocked (permissions / insecure context); the hash still updated.
        });
    }
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("click", onClick);
    };
  });

  // Whether ctrl (or cmd on Mac) is held. While held, the copy and edit
  // buttons swap icon, label, and target to their "view" alternates (raw
  // markdown / forge source), so the modifier-click shortcut shows what it
  // will do before the click. Reset on window blur so alt-tabbing away with
  // the key down doesn't strand the swapped state.
  let modifierHeld = $state(false);
  function trackModifier(event: KeyboardEvent): void {
    if (event.key === "Control" || event.key === "Meta") {
      modifierHeld = event.type === "keydown";
    }
  }

  // Copy markdown serves the exact bytes the /raw/ route does (reconstructed
  // frontmatter + docolin.live block + body), so a paste matches a curl or MCP
  // fetch. We hit /raw/ rather than copying doco.bodyText, which is body-only.
  let rawMarkdown = $state<string | null>(null);
  let rawMarkdownPromise: Promise<string> | null = null;

  // Re-fetch when navigating to a different doco or version.
  $effect(() => {
    void doco.versionId;
    rawMarkdown = null;
    rawMarkdownPromise = null;
  });

  function loadRawMarkdown(): Promise<string> {
    rawMarkdownPromise ??= fetch(rawHref)
      .then((res) => {
        if (!res.ok) throw new Error(`raw markdown request failed: ${String(res.status)}`);
        return res.text();
      })
      .then((text) => {
        rawMarkdown = text;
        return text;
      })
      .catch((error: unknown) => {
        // Don't cache a transient failure: a hover prefetch that hit a network
        // blip would otherwise make every later copy replay the rejection.
        rawMarkdownPromise = null;
        throw error;
      });
    return rawMarkdownPromise;
  }

  // Hover/focus priming is fire-and-forget; a failure here is not an action
  // the reader took, so it stays silent and the click path retries and toasts.
  function prefetchRawMarkdown(): void {
    loadRawMarkdown().catch(() => undefined);
  }

  let copiedMarkdown = $state(false);
  async function copyMarkdown(): Promise<void> {
    // Prefer the already-fetched text (primed on hover/focus) so the clipboard
    // write runs synchronously inside the click gesture, which Safari requires;
    // otherwise fetch now and accept the network round-trip.
    try {
      const markdown = rawMarkdown ?? (await loadRawMarkdown());
      await writeClipboard(markdown);
      recordDocoAnalytics({ event: "markdown_copy" });
      copiedMarkdown = true;
      setTimeout(() => {
        copiedMarkdown = false;
      }, 2000);
    } catch {
      // Network, 404, or clipboard-permission failure: let the reader retry.
      rawMarkdownPromise = null;
      toast.error(m.doco_copy_markdown_error());
    }
  }

  // The version picker is a Popover: bits-ui portals and collision-positions the
  // panel (it shifts to stay on-screen instead of overflowing the viewport on
  // mobile, the bug the old hand-rolled absolute panel had) and closes on
  // outside-click and Escape natively.
  let versionMenuOpen = $state(false);
</script>

<svelte:window
  onkeydown={trackModifier}
  onkeyup={trackModifier}
  onblur={() => (modifierHeld = false)}
/>

<DocoViewerNavbar {kindSegments} {atBottom} hideMobileSearch={!preview} />

<!-- pt-20 clears the fixed navbar (~50px) + reading breathing room.
     Sticky sidebars use top-20 to align below the navbar. -->
<!-- pb-24 below lg reserves room for the fixed mobile bottom bar so the last
     content and the discussions CTA are never hidden behind it. -->
<div class="flex gap-10 px-6 pt-24 pb-24 lg:pb-10">
  <!-- Sidebar column always rendered (empty when no sitemap) so the article
       column stays at the same horizontal position regardless of project
       config. Prevents layout shift between docos with and without sitemaps.
       Height budget: 7.5rem = top-20 sticky offset (5rem) + the container's
       pb-10 (2.5rem). A sticky element is confined to its parent's content
       box; anything taller gets pushed up at the very bottom of the scroll. -->
  <aside class="sticky top-20 hidden h-[calc(100vh-7.5rem)] w-60 shrink-0 self-start lg:block">
    {#if sitemap.length > 0}
      <ScrollArea bind:viewportRef={sidebarViewport} class="h-full">
        <nav class="pr-3 pb-6">
          <p class="text-muted-foreground mb-3 font-mono text-xs tracking-[0.18em] uppercase">
            {data.project.displayName ?? data.project.slug}
          </p>
          <ul class="flex flex-col gap-1 text-sm">
            {#each sitemap as node, i (`${String(i)}-${node.title}`)}
              <!-- eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -->
              {@render sitemapNode(node, 0, true, undefined)}
            {/each}
          </ul>
        </nav>
      </ScrollArea>
    {/if}
  </aside>

  <article class="min-w-0 flex-1">
    <div class="mx-auto max-w-3xl">
      <!-- Doco header in three visual zones answering distinct reader
           questions: identity (title + description), applicability (is this
           for me / how long), authorship (who & when & trust signals).
           Noise-suppression rules: hide "stable" status (default), hide
           "0 verified" in the header (show only in the version dropdown
           where comparison is the use case), no separate "Updated X" line
           (the version's age is the only updated time we have). -->
      <header class="mb-10">
        <!-- Title row: title (left) + action cluster (top-right).
             Discussions is the prominent affordance (outlined, primary-tinted)
             since reader engagement is a first-class goal for a docs platform.
             Copy markdown shrinks to icon-only with a tooltip so the title row
             doesn't get crowded; the action is still discoverable via hover. -->
        <!-- Stacks on mobile so a long title owns the full width instead of
             being squeezed by the shrink-0 action cluster. -->
        <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <h1
            class="text-foreground text-3xl font-semibold tracking-tight text-balance sm:text-4xl"
          >
            {doco.title}
          </h1>
          <div class="flex shrink-0 items-center gap-2 sm:mt-1">
            <!-- Per-doco actions menu, public (it now carries a public source
                 utility, not only moderation). Groups, frequency first and
                 destructive last: source utilities, then flag & moderate
                 (Report for any signed-in user, Request deletion for
                 moderators). -->
            <DropdownMenu.Root>
              <DropdownMenu.Trigger>
                {#snippet child({ props })}
                  <button
                    {...props}
                    class="text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center justify-center p-1.5 transition-colors max-sm:order-last max-sm:min-h-11 max-sm:min-w-11"
                    aria-label={m.doco_actions_more()}
                    title={m.doco_actions_more()}
                  >
                    <Ellipsis class="size-3.5" />
                  </button>
                {/snippet}
              </DropdownMenu.Trigger>
              <!-- w-auto overrides the component's anchor-width sizing: the
                   trigger is a tiny icon button, so anchor width would clamp
                   the panel to min-w and clip longer items like
                   "View source on Codeberg". -->
              <DropdownMenu.Content
                align="end"
                class="w-auto min-w-48 whitespace-nowrap"
                preventScroll={false}
              >
                <!-- On mobile the separate Copy and Edit icon buttons are hidden
                     to keep the header to Discussions + this menu, so surface
                     those two actions here instead (sm:hidden = mobile only). -->
                <DropdownMenu.Item onSelect={() => void copyMarkdown()} class="sm:hidden">
                  <Copy class="size-4" />
                  {m.doco_copy_markdown()}
                </DropdownMenu.Item>
                {#if editHref}
                  <DropdownMenu.Item class="sm:hidden">
                    {#snippet child({ props })}
                      <a
                        {...props}
                        href={editHref}
                        target="_blank"
                        rel="noopener"
                        onclick={() => {
                          recordDocoAnalytics({ event: "page_edit" });
                        }}
                      >
                        <Pencil class="size-4" />
                        {m.doco_edit_on_github()}
                      </a>
                    {/snippet}
                  </DropdownMenu.Item>
                {/if}
                <DropdownMenu.Separator class="sm:hidden" />
                <!-- The canonicalized markdown this page renders from; pinned
                     to the version when the URL carries an @ref. -->
                <DropdownMenu.Item>
                  {#snippet child({ props })}
                    <a
                      {...props}
                      href={rawHref}
                      target="_blank"
                      rel="noopener"
                      onclick={() => {
                        recordDocoAnalytics({ event: "raw_view" });
                      }}
                    >
                      <FileCode class="size-4" />
                      {m.doco_view_raw()}
                    </a>
                  {/snippet}
                </DropdownMenu.Item>
                {#if sourceHref}
                  <DropdownMenu.Item>
                    {#snippet child({ props })}
                      <a
                        {...props}
                        href={sourceHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        onclick={() => {
                          recordDocoAnalytics({ event: "source_view" });
                        }}
                      >
                        <ExternalLink class="size-4" />
                        {m.doco_view_source({ forge: sourceForgeName })}
                      </a>
                    {/snippet}
                  </DropdownMenu.Item>
                {/if}
                {#if signedIn}
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item onSelect={openReport} disabled={preview}>
                    <Flag class="size-4" />
                    {m.doco_report()}
                  </DropdownMenu.Item>
                  {#if canModerate}
                    <DropdownMenu.Item variant="destructive" onSelect={openRequestDeletion}>
                      <Trash2 class="size-4" />
                      {m.doco_request_deletion()}
                    </DropdownMenu.Item>
                  {/if}
                {/if}
              </DropdownMenu.Content>
            </DropdownMenu.Root>
            {#if preview}
              <span title={m.preview_action_disabled()}>
                <button
                  type="button"
                  disabled
                  class="border-primary/40 bg-primary/5 text-muted-foreground inline-flex cursor-not-allowed items-center gap-1.5 border px-3 py-1.5 text-xs font-medium opacity-60 max-sm:min-h-11"
                >
                  <MessagesSquare class="size-3.5" />
                  {m.doco_discussions_button()}
                </button>
              </span>
            {:else}
              <a
                href={discussionsHref}
                onclick={() => {
                  recordDocoAnalytics({ event: "discussion_open" });
                }}
                class="border-primary/40 bg-primary/5 text-foreground hover:border-primary hover:bg-primary/10 inline-flex items-center gap-1.5 border px-3 py-1.5 text-xs font-medium transition-colors max-sm:min-h-11"
              >
                <MessagesSquare class="size-3.5" />
                {m.doco_discussions_button()}
              </a>
            {/if}
            <!-- Copy and edit share one gesture rulebook: plain click = act
                 (copy / edit), ctrl/cmd or middle click = view (raw markdown /
                 forge source). Holding ctrl swaps icon and label to announce
                 the alternate. The visible paths to the same documents live in
                 the actions menu. -->
            <button
              type="button"
              onclick={(event) => {
                if (event.ctrlKey || event.metaKey) {
                  recordDocoAnalytics({ event: "raw_view" });
                  window.open(rawHref, "_blank", "noopener");
                  return;
                }
                void copyMarkdown();
              }}
              onauxclick={(event) => {
                if (event.button === 1) {
                  recordDocoAnalytics({ event: "raw_view" });
                  window.open(rawHref, "_blank", "noopener");
                }
              }}
              onpointerenter={prefetchRawMarkdown}
              onfocus={prefetchRawMarkdown}
              class="border-foreground/15 hover:border-foreground/40 text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center justify-center border p-1.5 transition-colors max-sm:hidden"
              aria-label={modifierHeld ? m.doco_view_raw() : m.doco_copy_markdown_aria()}
              title={modifierHeld
                ? m.doco_view_raw()
                : copiedMarkdown
                  ? m.doco_copy_markdown_done()
                  : m.doco_copy_markdown()}
            >
              {#if modifierHeld}
                <FileCode class="size-3.5" />
              {:else if copiedMarkdown}
                <Check class="size-3.5" />
              {:else}
                <Copy class="size-3.5" />
              {/if}
            </button>
            {#if editHref}
              <!-- Icon-only edit affordance. Lower attention than copy markdown
                   (smaller audience of would-be editors), pencil icon is the
                   standard pattern; the tooltip carries the full label.
                   A button (not a link) so it shares the copy button's gesture
                   rulebook: plain click = act (edit), ctrl/cmd or middle click
                   = view (forge source), icon swap on hold telegraphs it. -->
              <button
                type="button"
                onclick={(event) => {
                  const viewSource = event.ctrlKey || event.metaKey;
                  const target = viewSource ? (sourceHref ?? editHref) : editHref;
                  recordDocoAnalytics({ event: viewSource ? "source_view" : "page_edit" });
                  window.open(target, "_blank", "noopener");
                }}
                onauxclick={(event) => {
                  if (event.button === 1) {
                    const target = sourceHref ?? editHref;
                    recordDocoAnalytics({ event: "source_view" });
                    window.open(target, "_blank", "noopener");
                  }
                }}
                class="border-foreground/15 hover:border-foreground/40 text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center justify-center border p-1.5 transition-colors max-sm:hidden"
                aria-label={modifierHeld
                  ? m.doco_view_source({ forge: sourceForgeName })
                  : m.doco_edit_on_github()}
                title={modifierHeld
                  ? m.doco_view_source({ forge: sourceForgeName })
                  : m.doco_edit_on_github()}
              >
                {#if modifierHeld}
                  <ExternalLink class="size-3.5" />
                {:else}
                  <Pencil class="size-3.5" />
                {/if}
              </button>
            {/if}
          </div>
        </div>

        {#if doco.description}
          <p class="text-muted-foreground mt-3 text-lg leading-relaxed">{doco.description}</p>
        {/if}

        <!-- Applicability zone: type, difficulty, time. Prose-styled (not
             mono) since these are reading info, not technical metadata.
             Capitalized type for sentence-case appearance. -->
        <div class="text-muted-foreground mt-5 text-sm">
          <span class="text-foreground capitalize">{doco.type}</span>
          {#if doco.difficulty}
            <span class="text-muted-foreground/40"> · </span>
            <span class="capitalize">{doco.difficulty}</span>
          {/if}
          {#if timeEstimate}
            <span class="text-muted-foreground/40"> · </span>
            <span>{timeEstimate}</span>
          {:else}
            <span class="text-muted-foreground/40"> · </span>
            <span>{m.doco_meta_reading_time({ minutes: doco.readingMinutes })}</span>
          {/if}
        </div>

        {#if doco.appliesTo.length > 0}
          <div class="text-muted-foreground mt-1 text-sm">
            {m.doco_meta_applies_to()}
            <span class="text-foreground">{doco.appliesTo.join(", ")}</span>
          </div>
        {/if}

        <!-- Authorship zone: who wrote it, which version + how recent, and
             quiet trust signals (non-stable status, verified count when > 0).
             The version label itself is the dropdown trigger so the chevron
             stays unobtrusive instead of demanding attention as a separate
             button. -->
        <div class="text-muted-foreground mt-5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          {#if doco.authors.length > 0}
            <span>
              {m.doco_meta_by()}
              {#each doco.authors as author, i (i)}
                {#if i > 0}<span>{authorSeparator(i, doco.authors.length)}</span>{/if}
                {#if author.kind === "user" && author.deleted}
                  <span class="text-muted-foreground">{m.common_deleted_account()}</span>
                {:else if author.kind === "user"}
                  <a
                    href={localizeHref(`/${author.handle}`)}
                    class="text-foreground hover:text-primary transition-colors"
                  >
                    {author.displayName ?? `@${author.handle}`}
                  </a>
                {:else if author.url !== null}
                  <a
                    href={author.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="text-foreground hover:text-primary transition-colors"
                  >
                    {author.name}
                  </a>
                {:else}
                  <span class="text-foreground">{author.name}</span>
                {/if}
              {/each}
            </span>
            <span class="text-muted-foreground/40">·</span>
          {/if}

          <Popover.Root bind:open={versionMenuOpen}>
            <Popover.Trigger>
              {#snippet child({ props })}
                <button
                  {...props}
                  type="button"
                  class="text-muted-foreground hover:text-foreground inline-flex cursor-pointer items-center gap-1 transition-colors"
                  title={dateFormatter.format(new Date(doco.publishedAt))}
                >
                  <span class="text-foreground font-mono">
                    {doco.versionTag ??
                      (doco.commitSha === null
                        ? `v${String(doco.versionNumber)}`
                        : doco.commitSha.slice(0, 7))}
                  </span>
                  <span class="text-muted-foreground/40">·</span>
                  <span>{relativeTime(doco.publishedAt)}</span>
                  <ChevronDown class="size-3" />
                </button>
              {/snippet}
            </Popover.Trigger>
            <!-- Portaled + collision-positioned so it never overflows the viewport
                 on mobile; width capped to the screen. -->
            <Popover.Content
              align="start"
              class="border-foreground/15 bg-background w-72 max-w-[calc(100vw-2rem)] overflow-hidden rounded-none border p-0 text-xs shadow-md ring-0"
            >
              <ScrollArea class="max-h-64">
                <!-- A plain list of links, not selectable options, so no explicit
                     role (the <ul> is implicitly role="list"). A listbox would
                     promise arrow-key navigation and role="option" children that
                     do not exist here. -->
                <ul class="flex flex-col">
                  {#each doco.versions as v (v.versionNumber)}
                    {@const href = localizeHref(
                      `/${data.org.slug}/${data.project.slug}/${doco.pathFromProjectRoot}@${v.commitSha ?? String(v.versionNumber)}`,
                    )}
                    <li>
                      <a
                        {href}
                        onclick={() => (versionMenuOpen = false)}
                        class="hover:bg-muted/50 grid grid-cols-[auto_1fr_auto] items-center gap-3 px-3 py-2 transition-colors"
                        class:bg-muted={v.versionNumber === doco.versionNumber}
                      >
                        <span class="text-foreground font-mono">
                          {v.versionTag ??
                            (v.commitSha === null
                              ? `v${String(v.versionNumber)}`
                              : v.commitSha.slice(0, 7))}
                        </span>
                        <span class="text-muted-foreground">{relativeTime(v.publishedAt)}</span>
                        <span
                          class="text-muted-foreground inline-flex items-center gap-1 font-mono"
                        >
                          <PawPrint class="size-3" />
                          {v.pangoScore ?? "-"}
                        </span>
                      </a>
                    </li>
                  {/each}
                </ul>
              </ScrollArea>
            </Popover.Content>
          </Popover.Root>

          {#if doco.status !== "stable"}
            <span class="text-muted-foreground/40">·</span>
            <span class="text-amber-700">{doco.status}</span>
          {/if}
        </div>
      </header>

      {#if doco.deletedAt}
        <div class="border-destructive/40 bg-destructive/5 mb-6 flex items-start gap-3 border p-4">
          <AlertTriangle class="text-destructive mt-0.5 size-4 shrink-0" />
          <div class="text-sm">
            <p class="text-foreground font-medium">
              {m.dashboard_project_doco_badge_deleted()}
            </p>
            <p class="text-muted-foreground mt-1">
              {m.doco_deleted_body()}
            </p>
          </div>
        </div>
      {/if}

      <!-- Rendered body. .prose handles typography; the markdown renderer emits
           our callouts/admonitions; shiki handles code. -->
      <div
        bind:this={bodyEl}
        class="prose prose-stone dark:prose-invert prose-headings:scroll-mt-20 prose-headings:font-semibold prose-h1:hidden max-w-[72ch]"
      >
        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
        {@html doco.bodyHtml}
      </div>

      {#if !data.playground}
        <StampPrompt versionId={doco.versionId} score={liveScore} {signedIn} {preview} />
      {/if}

      <!-- End-of-article engagement zone. The Discussions CTA mirrors the
           top-header button, positioned where the eye lands after finishing
           the body. Edit lives at the top (next to Copy markdown) as an
           icon-only affordance for the contributor minority. -->
      <aside
        class="border-primary/40 bg-primary/5 mt-8 flex flex-col gap-3 border border-l-4 p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6"
      >
        <div class="min-w-0">
          <p class="text-foreground text-base font-medium">
            {m.doco_discussions_cta_title()}
          </p>
          <p class="text-muted-foreground mt-1 text-sm leading-relaxed">
            {m.doco_discussions_cta_body()}
          </p>
        </div>
        {#if preview}
          <span title={m.preview_action_disabled()} class="shrink-0">
            <button
              type="button"
              disabled
              class="bg-primary/60 text-primary-foreground inline-flex w-full cursor-not-allowed items-center justify-center gap-1.5 px-4 py-2 text-sm font-medium opacity-70"
            >
              <MessagesSquare class="size-4" />
              {m.doco_discussions_cta_action()}
            </button>
          </span>
        {:else}
          <a
            href={discussionsHref}
            class="bg-primary text-primary-foreground hover:bg-primary/90 inline-flex shrink-0 items-center gap-1.5 px-4 py-2 text-sm font-medium transition-colors"
          >
            <MessagesSquare class="size-4" />
            {m.doco_discussions_cta_action()}
          </a>
        {/if}
      </aside>

      {#if doco.prevNav !== null || doco.nextNav !== null}
        <footer class="mt-8 grid gap-4 text-sm md:grid-cols-2">
          {#if doco.prevNav}
            <a
              href={doco.prevNav.kind === "resolved"
                ? localizeHref(doco.prevNav.href)
                : doco.prevNav.href}
              onclick={() => {
                recordDocoAnalytics({ event: "page_prev" });
              }}
              class="group border-foreground/15 hover:border-primary hover:text-foreground flex items-center gap-3 border p-4 transition-all hover:-translate-x-1"
            >
              <ArrowLeft
                class="text-muted-foreground group-hover:text-primary size-4 shrink-0 transition-colors"
              />
              <span class="flex min-w-0 flex-1 flex-col">
                {#if doco.prevNav.kind === "resolved"}
                  <span class="text-foreground truncate font-medium">{doco.prevNav.title}</span>
                  <span class="text-muted-foreground truncate font-mono text-xs">
                    {doco.prevNav.kindPath}
                  </span>
                {:else}
                  <span class="text-foreground truncate font-mono text-sm">
                    {doco.prevNav.href}
                  </span>
                {/if}
              </span>
            </a>
          {:else}
            <div class="hidden md:block"></div>
          {/if}
          {#if doco.nextNav}
            <a
              href={doco.nextNav.kind === "resolved"
                ? localizeHref(doco.nextNav.href)
                : doco.nextNav.href}
              onclick={() => {
                recordDocoAnalytics({ event: "page_next" });
              }}
              class="group border-foreground/15 hover:border-primary hover:text-foreground flex items-center justify-between gap-3 border p-4 transition-all hover:translate-x-1 md:justify-end md:text-right"
            >
              <span class="flex min-w-0 flex-1 flex-col items-start md:items-end">
                {#if doco.nextNav.kind === "resolved"}
                  <span class="text-foreground truncate font-medium">{doco.nextNav.title}</span>
                  <span class="text-muted-foreground truncate font-mono text-xs">
                    {doco.nextNav.kindPath}
                  </span>
                {:else}
                  <span class="text-foreground truncate font-mono text-sm">
                    {doco.nextNav.href}
                  </span>
                {/if}
              </span>
              <ArrowRight
                class="text-muted-foreground group-hover:text-primary size-4 shrink-0 transition-colors"
              />
            </a>
          {:else}
            <div class="hidden md:block"></div>
          {/if}
        </footer>
      {/if}
    </div>
  </article>

  <!-- TOC column always rendered (empty when no headings) so the article
       column doesn't shift horizontally between short and long docos. -->
  <aside class="hidden w-60 shrink-0 xl:block">
    <div class="sticky top-20 pb-6">
      {#if !data.playground}
        <div class="border-foreground/15 divide-foreground/10 divide-y border-b">
          <PangoScoreRail score={liveScore} />
          <DocoStatsRail docoId={doco.id} {statsHref} />
        </div>
      {/if}
      {#if tocTree.length > 0}
        <nav class={!data.playground ? "pt-4" : undefined}>
          <p class="text-muted-foreground mb-3 font-mono text-xs tracking-[0.18em] uppercase">
            {m.doco_toc_heading()}
          </p>

          <!-- Layered scroll indicator:
             - background line: muted, full TOC height
             - active segment: primary, mapped proportionally from the
               viewport's doc range to TOC y-range via headingMap. Slides
               smoothly within each section as you scroll through its body;
               grows/shrinks based on how much of the doc is on screen.
             Items get left padding to clear the bar. No per-item borders to
             avoid two competing indicators. No CSS transition: with frequent
             scroll updates a transition just adds visible lag. And no
             font-weight change on the active item: bolding widens the text and
             re-wraps long headings every time the spy moves. -->
          <div class="relative" bind:this={tocBarEl}>
            <div class="bg-foreground/15 absolute top-0 bottom-0 left-0 w-px"></div>
            <div
              class="bg-primary absolute left-0 w-px"
              style:top="{indicatorRange.top}px"
              style:height="{indicatorRange.height}px"
            ></div>

            <ul class="flex flex-col text-sm">
              <li>
                <button
                  type="button"
                  onclick={scrollToTop}
                  class="text-muted-foreground hover:text-foreground block w-full cursor-pointer py-1 pr-2 pl-3 text-left transition-colors"
                >
                  ↑ {m.doco_toc_back_to_top()}
                </button>
              </li>
              {#each tocTree as section, i (section.h2.id)}
                <li>
                  <a
                    href={"#" + section.h2.id}
                    onclick={() => {
                      pinSectionForId(section.h2.id);
                    }}
                    class="block py-1 pr-2 pl-3 transition-colors"
                    class:text-foreground={i === activeSectionIndex}
                    class:text-muted-foreground={i !== activeSectionIndex}
                    class:hover:text-foreground={i !== activeSectionIndex}
                  >
                    {section.h2.text}
                  </a>
                  {#if i === expandedSectionIndex && section.h3s.length > 0}
                    <ul transition:slide={{ duration: 150 }} class="flex flex-col">
                      {#each section.h3s as h3 (h3.id)}
                        <li>
                          <a
                            href={"#" + h3.id}
                            onclick={() => {
                              pinSectionForId(h3.id);
                            }}
                            class="block py-1 pr-2 pl-6 transition-colors"
                            class:text-foreground={activeId === h3.id}
                            class:text-muted-foreground={activeId !== h3.id}
                            class:hover:text-foreground={activeId !== h3.id}
                          >
                            {h3.text}
                          </a>
                        </li>
                      {/each}
                    </ul>
                  {/if}
                </li>
              {/each}
            </ul>
          </div>
        </nav>
      {/if}
    </div>
  </aside>
</div>

<!-- Subtle fade-to-background at viewport bottom. Hints "there's more below"
     without being visually loud. Fixed positioning so it stays as the reader
     scrolls; pointer-events-none so it doesn't intercept clicks. Hidden below
     lg where the opaque mobile bottom bar occupies this zone instead. -->
<div
  aria-hidden="true"
  class="from-background pointer-events-none fixed inset-x-0 bottom-0 z-10 hidden h-16 bg-gradient-to-t to-transparent lg:block"
></div>

<!-- Thumb-reachable navigation for narrow screens; lg:hidden inside. Surfaces
     the sitemap, TOC, search, and Pango score that the side rails carry on
     desktop. Suppressed in preview, where PreviewBar owns the bottom-left. -->
{#if !preview}
  <MobileDocoBar
    pangoScore={liveScore}
    progress={readingProgress}
    showPango={!data.playground}
    hasSitemap={sitemap.length > 0}
    hasToc={tocTree.length > 0}
    onSearch={() => (commandPalette.open = true)}
  >
    {#snippet contents(close: () => void)}
      <nav class="pb-2">
        <p class="text-muted-foreground mb-3 font-mono text-xs tracking-[0.18em] uppercase">
          {data.project.displayName ?? data.project.slug}
        </p>
        <ul class="flex flex-col gap-1 text-base">
          {#each sitemap as node, i (`${String(i)}-${node.title}`)}
            <!-- eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -->
            {@render sitemapNode(node, 0, false, close)}
          {/each}
        </ul>
      </nav>
    {/snippet}

    {#snippet onThisPage(close: () => void)}
      <!-- Full outline in the sheet (every H3 shown, unlike the desktop rail's
         progressive expansion): in a modal the reader wants to see and jump to
         anything at once. Tapping scrolls and closes. -->
      <nav class="pb-2">
        <ul class="flex flex-col text-base">
          <li>
            <button
              type="button"
              onclick={() => {
                scrollToTop();
                close();
              }}
              class="text-muted-foreground hover:text-foreground block w-full cursor-pointer py-2.5 text-left transition-colors"
            >
              ↑ {m.doco_toc_back_to_top()}
            </button>
          </li>
          {#each tocTree as section, i (section.h2.id)}
            <li>
              <a
                href={"#" + section.h2.id}
                onclick={() => {
                  pinSectionForId(section.h2.id);
                  close();
                }}
                class="block py-2.5 transition-colors"
                class:text-foreground={i === activeSectionIndex}
                class:text-muted-foreground={i !== activeSectionIndex}
                class:hover:text-foreground={i !== activeSectionIndex}
              >
                {section.h2.text}
              </a>
              {#if section.h3s.length > 0}
                <ul class="flex flex-col">
                  {#each section.h3s as h3 (h3.id)}
                    <li>
                      <a
                        href={"#" + h3.id}
                        onclick={() => {
                          pinSectionForId(h3.id);
                          close();
                        }}
                        class="block py-2.5 pl-4 transition-colors"
                        class:text-foreground={activeId === h3.id}
                        class:text-muted-foreground={activeId !== h3.id}
                        class:hover:text-foreground={activeId !== h3.id}
                      >
                        {h3.text}
                      </a>
                    </li>
                  {/each}
                </ul>
              {/if}
            </li>
          {/each}
        </ul>
      </nav>
    {/snippet}

    {#snippet pango(close: () => void)}
      <div class="border-foreground/10 divide-foreground/10 divide-y border-y">
        <PangoScoreRail score={liveScore} />
        <a
          href={statsHref}
          onclick={close}
          class="text-muted-foreground hover:text-foreground flex min-h-11 items-center justify-between gap-3 py-2.5 text-sm transition-colors"
        >
          {m.doco_stats_label()}
          <ArrowRight class="size-4" />
        </a>
      </div>
      <button
        type="button"
        onclick={() => {
          close();
          scrollToStampPrompt();
        }}
        class="border-foreground/15 hover:border-foreground/40 text-foreground mt-5 inline-flex min-h-11 w-full cursor-pointer items-center justify-center border px-4 text-sm font-medium transition-colors"
      >
        {m.doco_pango_score_stamp_it()}
      </button>
    {/snippet}
  </MobileDocoBar>
{/if}

<!-- `dense` packs rows tight for the desktop rail; the mobile Contents sheet
     passes false so its links are comfortable touch targets. -->
<!-- onNavigate: the mobile Contents sheet passes closeAll so a tap closes the
     sheet (including a tap on the current page's own entry, which does not
     navigate and so is missed by afterNavigate). Desktop passes undefined. -->
{#snippet sitemapNode(
  node: SitemapNode,
  depth: number,
  dense: boolean,
  onNavigate: (() => void) | undefined,
)}
  {@const isActive = node.url !== undefined && node.url === currentPageUrl}
  <li>
    {#if node.url}
      <a
        href={localizeHref(node.url)}
        onclick={onNavigate}
        class="block transition-colors {dense ? 'py-0.5' : 'py-2'}"
        class:text-foreground={isActive}
        class:font-medium={isActive}
        class:text-muted-foreground={!isActive}
        class:hover:text-foreground={!isActive}
        style:padding-left="{String(depth * 12)}px"
        aria-current={isActive ? "page" : undefined}
      >
        {node.title}
      </a>
    {:else}
      <div
        class="text-foreground font-medium {dense ? 'py-1' : 'py-2.5'}"
        style:padding-left="{depth * 12}px"
      >
        {node.title}
      </div>
    {/if}
    {#if node.children && node.children.length > 0}
      <ul class="flex flex-col gap-1">
        {#each node.children as child, i (`${String(i)}-${child.title}`)}
          <!-- eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -->
          {@render sitemapNode(child, depth + 1, dense, onNavigate)}
        {/each}
      </ul>
    {/if}
  </li>
{/snippet}

<!-- Moderation dialogs for the displayed version (portaled, position-agnostic). -->
<ReportDialog bind:open={reportOpen} target={reportTarget} />
<RequestDeletionDialog bind:open={requestDeletionOpen} target={requestDeletionTarget} />
