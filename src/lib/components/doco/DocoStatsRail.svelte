<script lang="ts">
  import { m } from "$paraglide/messages";
  import BarChart3 from "@lucide/svelte/icons/chart-no-axes-combined";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import ArrowUpRight from "@lucide/svelte/icons/arrow-up-right";
  import * as Sheet from "$lib/components/ui/sheet";
  import * as ScrollArea from "$lib/components/ui/scroll-area";
  import DocoEvidenceContent from "$lib/components/analytics/DocoEvidenceContent.svelte";
  import type { DocoStatsResponse } from "$lib/analytics/public-stats";

  let { docoId, statsHref }: { docoId: string; statsHref: string } = $props();

  let open = $state(false);
  let loadState = $state<"idle" | "loading" | "ready" | "error">("idle");
  let stats = $state<DocoStatsResponse | null>(null);
  let loadedDocoId = $state<string | null>(null);

  $effect(() => {
    const currentDocoId = docoId;
    if (!open || (loadedDocoId === currentDocoId && stats !== null)) return;

    const controller = new AbortController();
    loadState = "loading";
    void (async () => {
      try {
        const response = await fetch(`/api/stats/doco/${currentDocoId}`, {
          credentials: "omit",
          signal: controller.signal,
        });
        if (!response.ok) {
          loadState = "error";
          return;
        }
        stats = (await response.json()) as DocoStatsResponse;
        loadedDocoId = currentDocoId;
        loadState = "ready";
      } catch {
        // A public evidence panel can fail only at the network boundary. Keep
        // the reader on the doco and surface a quiet, localized error in place.
        if (!controller.signal.aborted) loadState = "error";
      }
    })();
    return () => {
      controller.abort();
    };
  });
</script>

<button
  type="button"
  onclick={() => (open = true)}
  class="text-muted-foreground hover:text-foreground flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 py-2.5 text-sm transition-colors"
>
  <span class="flex min-w-0 items-center gap-2">
    <BarChart3 class="size-4 shrink-0" />
    <span class="truncate">{m.doco_stats_label()}</span>
  </span>
  <ChevronRight class="size-4 shrink-0" />
</button>

<Sheet.Root bind:open>
  <Sheet.Content side="right" class="w-full gap-0 overflow-hidden p-0 sm:!max-w-2xl">
    <Sheet.Header class="px-5 pt-6 pr-14 pb-5 text-left sm:px-8 sm:pr-16">
      <Sheet.Title>{m.stats_record_title()}</Sheet.Title>
      <Sheet.Description>{m.stats_record_description()}</Sheet.Description>
    </Sheet.Header>

    <ScrollArea.Root class="min-h-0 flex-1" scrollbarYClasses="py-2">
      <div class="px-5 pt-3 pb-8 sm:px-8">
        {#if loadState === "ready" && stats !== null}
          <DocoEvidenceContent {stats} />
        {:else if loadState === "error"}
          <p class="text-muted-foreground border-foreground/12 border-y py-8 text-sm">
            {m.doco_stats_unavailable()}
          </p>
        {:else}
          <div class="animate-pulse" aria-label={m.doco_stats_loading()}>
            <div class="bg-muted h-5 w-40"></div>
            <div class="bg-muted mt-3 h-3 w-full max-w-md"></div>
            <div class="border-foreground/10 mt-5 grid h-40 grid-cols-2 border-y">
              <div class="border-foreground/10 border-r"></div>
            </div>
          </div>
        {/if}
      </div>
    </ScrollArea.Root>

    <div class="border-foreground/12 border-t px-5 py-3 sm:px-8">
      <a
        href={statsHref}
        class="text-primary hover:text-primary/80 flex min-h-11 items-center justify-between gap-3 text-sm font-medium transition-colors"
      >
        {m.doco_stats_view_full()}
        <ArrowUpRight class="size-4" />
      </a>
    </div>
  </Sheet.Content>
</Sheet.Root>
