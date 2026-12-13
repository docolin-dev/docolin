<script lang="ts">
  import { flushSync, type Snippet } from "svelte";
  import { afterNavigate } from "$app/navigation";
  import { m } from "$paraglide/messages";
  import * as Sheet from "$lib/components/ui/sheet";
  import FolderTree from "@lucide/svelte/icons/folder-tree";
  import List from "@lucide/svelte/icons/list";
  import Search from "@lucide/svelte/icons/search";
  import PawPrint from "@lucide/svelte/icons/paw-print";
  import X from "@lucide/svelte/icons/x";
  import {
    MOBILE_BAR_DESKTOP_QUERY,
    reconcileSheetState,
    resolveCloseFocusButton,
    shouldIgnoreOutsideInteraction,
    transitionToggleSheet,
    type BarButtonKey,
    type CloseFocusTarget,
    type SheetTab,
  } from "./mobile-doco-bar";

  // Thumb-reachable bottom bar for the doco reader on narrow screens. The
  // desktop layout carries navigation in two side rails: the sitemap tree
  // (hidden below lg) and the on-this-page TOC + Pango rail (hidden below xl).
  // On a phone both rails vanish with no substitute, and the search trigger is
  // ⌘K-only (unusable by touch). This bar surfaces all three plus search as
  // bottom sheets docked above the bar, so opening, switching, and closing
  // all stay under the thumb instead of reaching to the top corner of a sheet.
  //
  // The whole bar is lg:hidden: a phone / portrait-tablet affordance. At lg and
  // up the sitemap sidebar returns and a bottom tab bar would feel out of place
  // on a pointer device. (Between lg and xl the on-this-page TOC and Pango rail
  // are still hidden; surfacing those on that band is a separate follow-up.)
  let {
    pangoScore,
    progress,
    showPango,
    hasSitemap,
    hasToc,
    onSearch,
    contents,
    onThisPage,
    pango,
  }: {
    /** Current Pango score for the always-visible chip; null when unrated. */
    pangoScore: number | null;
    /** Reading progress 0..1, drives the hairline across the bar's top edge. */
    progress: number;
    /** Whether to show the Pango chip + sheet (hidden in the dev playground). */
    showPango: boolean;
    /** Whether the doco has a sitemap tree to show under Contents. */
    hasSitemap: boolean;
    /** Whether the doco has headings to show under On this page. */
    hasToc: boolean;
    /** Opens the global ⌘K search palette. */
    onSearch: () => void;
    /** Sitemap tree body; receives a close callback so a tap closes the sheet
     *  (afterNavigate alone misses a tap on the current page's own entry). */
    contents: Snippet<[() => void]>;
    /** TOC list body; receives a close callback for its links. */
    onThisPage: Snippet<[() => void]>;
    /** Pango rail body; receives a close callback for its stamp action. */
    pango: Snippet<[() => void, boolean]>;
  } = $props();

  // Tailwind v4 maps rotate-* and scale-* to the standalone CSS `rotate` and
  // `scale` properties (not `transform`), so list them explicitly.
  const ICON_SWAP =
    "transition-[rotate,scale,opacity] duration-200 ease-out motion-reduce:transition-none";

  const sheetContentId = $props.id();

  // activeSheet drives open state and bar icons; renderedSheet lingers through
  // the 200ms slide-out animation so the sheet body does not blank out mid-exit.
  let activeSheet = $state<SheetTab | null>(null);
  let renderedSheet = $state<SheetTab | null>(null);
  let navEl = $state<HTMLElement | null>(null);
  let navHeight = $state(0);
  let sheetContentEl = $state<HTMLElement | null>(null);
  let closeFocusTarget: CloseFocusTarget = null;
  const barButtons: Record<BarButtonKey, HTMLButtonElement | null> = {
    pango: null,
    contents: null,
    toc: null,
    search: null,
  };

  const hasAnySheet = $derived(showPango || hasSitemap || hasToc);
  const barOffset = $derived(
    navHeight > 0 ? `${String(navHeight)}px` : "calc(3.5rem + env(safe-area-inset-bottom))",
  );
  const sheetTitle = $derived.by(() => {
    if (renderedSheet === "contents") return m.doco_mobilebar_contents();
    if (renderedSheet === "toc") return m.doco_toc_heading();
    if (renderedSheet === "pango") return m.doco_pango_score_label();
    return "";
  });

  function closeAll(): void {
    activeSheet = null;
  }

  function toggleSheet(tab: SheetTab): void {
    const next = transitionToggleSheet(activeSheet, renderedSheet, tab);
    renderedSheet = next.renderedSheet;
    activeSheet = next.activeSheet;
    closeFocusTarget = next.closeFocusTarget;
    if (next.shouldResetScroll && sheetContentEl) {
      sheetContentEl.scrollTop = 0;
    }
  }

  function handleSearch(): void {
    if (activeSheet !== null) {
      // Flush sheet close synchronously so FocusScope unmounts and moves focus
      // to the Search button BEFORE SearchCommand mounts and captures
      // document.activeElement as its durable return-focus target.
      closeFocusTarget = "search";
      flushSync(() => {
        activeSheet = null;
      });
    }
    onSearch();
  }

  function handleInteractOutside(event: PointerEvent): void {
    // Taps on the bottom bar are handled by the bar's own buttons, and taps
    // inside the sheet guard against a canceled touch gesture on the bar
    // leaving DismissibleLayer's one-shot document click listener armed.
    if (shouldIgnoreOutsideInteraction(event.target, navEl, sheetContentEl)) {
      event.preventDefault();
    }
  }

  function handleCloseAutoFocus(event: Event): void {
    const resolution = resolveCloseFocusButton(closeFocusTarget, barButtons);
    closeFocusTarget = null;
    if (resolution.preventDefault) {
      event.preventDefault();
      resolution.focusTarget?.focus({ preventScroll: true });
    }
  }

  // Reconcile open and rendered sheet state if tab availability changes reactively.
  $effect(() => {
    const next = reconcileSheetState(activeSheet, renderedSheet, {
      showPango,
      hasSitemap,
      hasToc,
    });
    if (next.activeSheet !== activeSheet) activeSheet = next.activeSheet;
    if (next.renderedSheet !== renderedSheet) renderedSheet = next.renderedSheet;
  });

  // Close if the viewport matches Tailwind's lg breakpoint (64rem), where the
  // bottom bar hides via lg:hidden.
  $effect(() => {
    const mq = window.matchMedia(MOBILE_BAR_DESKTOP_QUERY);
    const onChange = (e: MediaQueryListEvent): void => {
      if (e.matches) {
        closeFocusTarget = "none";
        activeSheet = null;
      }
    };
    mq.addEventListener("change", onChange);
    return () => {
      mq.removeEventListener("change", onChange);
    };
  });

  // A sitemap tap navigates to another doco (client-side), which keeps this
  // component mounted, so the sheet would otherwise stay open across the
  // transition. Close everything once navigation settles without pulling focus
  // away from SvelteKit's post-navigation focus target.
  afterNavigate(() => {
    closeFocusTarget = "none";
    activeSheet = null;
  });
</script>

<!-- pb via env() keeps the bar clear of the home indicator on notched phones;
     no spacing token expresses the safe-area inset. z-[48] keeps the bar
     above its own docked sheets (z-[45]/z-[46]) so they slide cleanly out from
     behind it, while staying below z-50 modals (MobileNavMenu, CommandPalette).
     Both the solid background and pointer-events-auto are scoped to
     renderedSheet !== null so the bar stays opaque and tappable through the
     full slide-out animation without bypassing BodyScrollLock for other
     overlay-less poppers when no bar sheet is mounted. -->
<nav
  bind:this={navEl}
  bind:offsetHeight={navHeight}
  aria-label={m.doco_mobilebar_nav()}
  class="border-foreground/10 fixed inset-x-0 bottom-0 z-[48] border-t pb-[env(safe-area-inset-bottom)] lg:hidden {renderedSheet !==
  null
    ? 'bg-background pointer-events-auto'
    : 'bg-background/95 backdrop-blur-md'}"
>
  <div class="bg-foreground/10 pointer-events-none absolute inset-x-0 top-0 h-0.5">
    <div
      class="bg-primary h-full origin-left"
      style:width="{Math.max(0, Math.min(1, progress)) * 100}%"
    ></div>
  </div>

  <!-- Fixed left-to-right order so button positions never move between docos
       (muscle memory): the glanceable Pango number on the left (rarely tapped,
       read at rest), then cross-doc Contents, in-doc On this page, and the
       Search utility on the reachable right. A slot with no content is disabled,
       never removed, so the four-up grid never reflows. -->
  <div class="mx-auto flex max-w-3xl items-stretch">
    <button
      bind:this={barButtons.pango}
      type="button"
      onclick={() => {
        toggleSheet("pango");
      }}
      disabled={!showPango}
      aria-expanded={activeSheet === "pango"}
      aria-controls={activeSheet === "pango" ? sheetContentId : undefined}
      class="flex min-h-14 flex-1 flex-col items-center justify-center gap-1 px-1 py-2 transition-colors {!showPango
        ? 'text-muted-foreground/40 cursor-default'
        : activeSheet === 'pango'
          ? 'text-foreground cursor-pointer'
          : 'text-muted-foreground hover:text-foreground cursor-pointer'}"
      aria-label={activeSheet === "pango"
        ? m.doco_mobilebar_close({ section: m.doco_pango_score_label() })
        : m.doco_pango_score_label()}
    >
      <span class="relative flex h-5 items-center justify-center">
        <span
          aria-hidden="true"
          class="flex items-center gap-1 text-sm font-semibold tabular-nums {ICON_SWAP} {showPango
            ? 'text-foreground'
            : ''} {activeSheet === 'pango'
            ? 'pointer-events-none scale-0 rotate-90 opacity-0'
            : 'scale-100 rotate-0 opacity-100'}"
        >
          <PawPrint class="size-4" />
          {showPango ? (pangoScore ?? "-") : "-"}
        </span>
        <X
          aria-hidden="true"
          class="absolute size-5 {ICON_SWAP} {activeSheet === 'pango'
            ? 'scale-100 rotate-0 opacity-100'
            : 'pointer-events-none scale-0 -rotate-90 opacity-0'}"
        />
      </span>
      <span class="w-full truncate text-center text-[11px] leading-none">
        {m.doco_pango_score_label()}
      </span>
    </button>

    <!-- eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -->
    {@render barButton(
      "contents",
      FolderTree,
      m.doco_mobilebar_contents(),
      () => {
        toggleSheet("contents");
      },
      !hasSitemap,
      activeSheet === "contents",
      sheetContentId,
    )}
    <!-- eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -->
    {@render barButton(
      "toc",
      List,
      m.doco_toc_heading(),
      () => {
        toggleSheet("toc");
      },
      !hasToc,
      activeSheet === "toc",
      sheetContentId,
    )}
    <!-- eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -->
    {@render barButton("search", Search, m.doco_mobilebar_search(), handleSearch, false, false)}
  </div>
</nav>

{#snippet barButton(
  buttonKey: BarButtonKey,
  Icon: typeof Search,
  label: string,
  onclick: () => void,
  disabled: boolean,
  active: boolean,
  controlsId?: string,
)}
  <button
    bind:this={barButtons[buttonKey]}
    type="button"
    {onclick}
    {disabled}
    aria-expanded={controlsId !== undefined ? active : undefined}
    aria-controls={active ? controlsId : undefined}
    class="flex min-h-14 flex-1 flex-col items-center justify-center gap-1 px-1 py-2 transition-colors {disabled
      ? 'text-muted-foreground/40 cursor-default'
      : active
        ? 'text-foreground cursor-pointer'
        : 'text-muted-foreground hover:text-foreground cursor-pointer'}"
    aria-label={active ? m.doco_mobilebar_close({ section: label }) : label}
  >
    <span class="relative flex size-5 items-center justify-center">
      <Icon
        aria-hidden="true"
        class="size-5 {ICON_SWAP} {active
          ? 'pointer-events-none scale-0 rotate-90 opacity-0'
          : 'scale-100 rotate-0 opacity-100'}"
      />
      {#if controlsId !== undefined}
        <X
          aria-hidden="true"
          class="absolute size-5 {ICON_SWAP} {active
            ? 'scale-100 rotate-0 opacity-100'
            : 'pointer-events-none scale-0 -rotate-90 opacity-0'}"
        />
      {/if}
    </span>
    <span class="w-full truncate text-center text-[11px] leading-none">{label}</span>
  </button>
{/snippet}

{#if hasAnySheet}
  <Sheet.Root
    open={activeSheet !== null}
    onOpenChange={(open) => {
      if (!open) activeSheet = null;
    }}
    onOpenChangeComplete={(open) => {
      if (!open && activeSheet === null) renderedSheet = null;
    }}
  >
    <Sheet.Content
      id={sheetContentId}
      bind:ref={sheetContentEl}
      side="bottom"
      showCloseButton={false}
      onInteractOutside={handleInteractOutside}
      onCloseAutoFocus={handleCloseAutoFocus}
      overlayProps={{
        class: "z-[45] lg:hidden",
        style: `bottom: ${barOffset};`,
      }}
      class="z-[46] overflow-y-auto rounded-none px-4 pt-4 pb-5 lg:hidden"
      style="bottom: {barOffset}; max-height: min(75dvh, calc(100dvh - {barOffset} - 4.5rem));"
    >
      <Sheet.Header class="px-0 py-0">
        <Sheet.Title>{sheetTitle}</Sheet.Title>
      </Sheet.Header>
      {#if renderedSheet === "contents" && hasSitemap}
        {@render contents(closeAll)}
      {:else if renderedSheet === "toc" && hasToc}
        {@render onThisPage(closeAll)}
      {:else if renderedSheet === "pango" && showPango}
        {@render pango(closeAll, activeSheet === "pango")}
      {/if}
      <!-- bits-ui marks Sheet.Content aria-modal="true" and traps focus inside
           it, which hides the sibling bottom bar from VoiceOver/TalkBack and
           keyboard Tab. Placed last so initial open focus still lands on the
           sheet content; visually hidden unless keyboard-focused. -->
      <Sheet.Close
        class="bg-popover text-foreground ring-ring sr-only focus-visible:not-sr-only focus-visible:mt-2 focus-visible:inline-flex focus-visible:min-h-11 focus-visible:items-center focus-visible:justify-center focus-visible:gap-2 focus-visible:self-end focus-visible:px-3 focus-visible:text-sm focus-visible:font-medium focus-visible:ring-2 focus-visible:outline-none"
      >
        <X class="size-4" aria-hidden="true" />
        {m.doco_mobilebar_close({ section: sheetTitle })}
      </Sheet.Close>
    </Sheet.Content>
  </Sheet.Root>
{/if}
