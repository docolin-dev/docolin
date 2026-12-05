<script lang="ts">
  import { onMount } from "svelte";
  import { m } from "$paraglide/messages";
  import * as Popover from "$lib/components/ui/popover";
  import Ladybird from "$lib/components/icons/Ladybird.svelte";
  import { detectLadybirdVersion } from "$lib/client/platform";

  // Client-only Ladybird browser easter egg. Starts hidden during SSR so cached
  // HTML stays identical across all browsers, then reveals on mount only when
  // `navigator.userAgent` carries the `Ladybird/` token (and hasn't been
  // dismissed for the current tab session).
  const DISMISS_KEY = "docolin:ladybird-dismissed";

  interface Props {
    /** Compact chip for dense app/doco navbars that have centered search + breadcrumbs. */
    compact?: boolean;
    /** Popover alignment relative to the badge trigger. */
    align?: "start" | "center" | "end";
  }

  let { compact = false, align = "start" }: Props = $props();

  let visible = $state(false);
  let open = $state(false);
  let version = $state<string | null>(null);

  onMount(() => {
    try {
      if (sessionStorage.getItem(DISMISS_KEY) === "1") return;
    } catch {
      // Storage may be unavailable under strict privacy modes.
    }

    const detected = detectLadybirdVersion();
    if (detected !== null) {
      version = detected;
      visible = true;
    }
  });

  function dismiss(): void {
    open = false;
    visible = false;
    try {
      sessionStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // Storage may be unavailable under strict privacy modes; in-memory hide still holds.
    }
  }
</script>

{#if visible}
  <Popover.Root bind:open>
    <Popover.Trigger>
      {#snippet child({ props })}
        <button
          {...props}
          type="button"
          aria-label={m.nav_ladybird_aria()}
          title={m.nav_ladybird_badge()}
          class={compact
            ? "group border-destructive/30 bg-destructive/8 text-foreground hover:border-destructive/55 hover:bg-destructive/14 relative inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 border px-2 text-xs font-medium tracking-tight whitespace-nowrap transition-colors after:absolute after:top-1/2 after:left-1/2 after:size-full after:min-h-11 after:min-w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"
            : "group border-destructive/30 bg-destructive/8 text-foreground hover:border-destructive/55 hover:bg-destructive/14 relative inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 border px-2 text-xs font-medium tracking-tight whitespace-nowrap transition-colors after:absolute after:top-1/2 after:left-1/2 after:size-full after:min-h-11 after:min-w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"}
        >
          <Ladybird
            class="size-3.5 shrink-0 transition-transform duration-200 group-hover:-rotate-12"
          />
          {#if compact}
            <span class="hidden xl:inline">{m.nav_ladybird_badge_short()}</span>
          {:else}
            <span class="xl:hidden">{m.nav_ladybird_badge_short()}</span>
            <span class="hidden xl:inline">{m.nav_ladybird_badge()}</span>
          {/if}
        </button>
      {/snippet}
    </Popover.Trigger>

    <Popover.Content
      {align}
      sideOffset={8}
      class="border-foreground/15 bg-background w-72 rounded-none border p-4 shadow-md ring-0"
    >
      <div class="flex items-start gap-2.5">
        <span
          class="border-destructive/30 bg-destructive/10 mt-0.5 inline-flex size-8 shrink-0 items-center justify-center border"
        >
          <Ladybird class="size-4.5" />
        </span>
        <div class="min-w-0 space-y-1">
          <p class="text-foreground text-sm leading-snug font-semibold tracking-tight">
            {m.nav_ladybird_title()}
          </p>
          <p class="text-muted-foreground text-xs leading-relaxed">
            {m.nav_ladybird_body()}
          </p>
        </div>
      </div>

      <div
        class="border-foreground/10 mt-3 flex items-center justify-between gap-3 border-t pt-2.5"
      >
        {#if version}
          <span class="text-muted-foreground font-mono text-[11px]">Ladybird/{version}</span>
        {:else}
          <span class="text-muted-foreground font-mono text-[11px]">Ladybird</span>
        {/if}
        <button
          type="button"
          onclick={dismiss}
          class="text-muted-foreground hover:text-foreground relative inline-flex cursor-pointer items-center text-[11px] underline-offset-4 transition-colors after:absolute after:top-1/2 after:left-1/2 after:size-full after:min-h-11 after:min-w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-[''] hover:underline"
        >
          {m.nav_ladybird_dismiss()}
        </button>
      </div>
    </Popover.Content>
  </Popover.Root>
{/if}
