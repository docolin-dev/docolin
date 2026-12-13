<script lang="ts">
  import type { Component, ComponentProps } from "svelte";
  import { m } from "$paraglide/messages";
  import StatsPath from "./StatsPath.svelte";
  import StatsMethod from "$lib/components/stats/StatsMethod.svelte";
  import BarChart3 from "@lucide/svelte/icons/chart-no-axes-combined";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import ArrowUpRight from "@lucide/svelte/icons/arrow-up-right";
  import * as Sheet from "$lib/components/ui/sheet";
  import * as ScrollArea from "$lib/components/ui/scroll-area";
  import { readPublicStats } from "$lib/client/public-stats";
  import { localizeHref } from "$paraglide/runtime";
  import type { PublicSubjectStats as DocoStatsResponse } from "$lib/stats/types";

  let { id: docoId, href: statsHref }: { id: string; href: string } = $props();

  let open = $state(false);
  let loadState = $state<"idle" | "loading" | "ready" | "error">("idle");
  let stats = $state<DocoStatsResponse | null>(null);
  let loadedDocoId = $state<string | null>(null);
  // The panel pulls in the whole stats view and the charting library behind it. Imported here
  // rather than at the top so a reader who never opens the sheet never downloads any of it, the
  // same reason the doco page's own charts are lazy.
  let EvidenceContent = $state<Component<
    ComponentProps<typeof import("$lib/components/stats/DocoEvidenceContent.svelte").default>
  > | null>(null);

  $effect(() => {
    const currentDocoId = docoId;
    if (!open || (loadedDocoId === currentDocoId && stats !== null)) return;

    const controller = new AbortController();
    loadState = "loading";
    void (async () => {
      try {
        // A public evidence panel can fail at the network boundary, and the chunk it needs is
        // fetched over the same one. Keep the reader on the doco and surface a quiet, localized
        // error in place. Only the chunk import can throw here; the read answers null.
        const [payload, module] = await Promise.all([
          readPublicStats<DocoStatsResponse>(`/api/stats/doco/${currentDocoId}`, controller.signal),
          import("$lib/components/stats/DocoEvidenceContent.svelte"),
        ]);
        if (controller.signal.aborted) return;
        if (payload === null) {
          loadState = "error";
          return;
        }
        stats = payload;
        EvidenceContent = module.default;
        loadedDocoId = currentDocoId;
        loadState = "ready";
      } catch {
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
  <Sheet.Content
    side="right"
    class="gap-0 overflow-hidden p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl"
  >
    <Sheet.Header class="px-5 pt-6 pr-14 pb-5 text-left sm:px-8 sm:pr-16">
      <div class="flex flex-wrap items-center justify-between gap-x-4">
        <Sheet.Title>{m.stats_record_title()}</Sheet.Title>
        <StatsMethod />
      </div>
      <Sheet.Description class="sr-only">{m.stats_record_description()}</Sheet.Description>
    </Sheet.Header>

    <ScrollArea.Root class="min-h-0 flex-1" scrollbarYClasses="py-2">
      <div class="px-5 pt-3 pb-8 sm:px-8">
        {#if loadState === "ready" && stats !== null && EvidenceContent !== null}
          <EvidenceContent {stats} unratedClass="mb-6" scoreClass="mb-8" />
        {:else if loadState === "error"}
          <p class="text-muted-foreground border-foreground/12 border-y py-8 text-sm" role="status">
            {m.doco_stats_unavailable()}
          </p>
        {:else}
          <div class="motion-safe:animate-pulse" role="status" aria-label={m.doco_stats_loading()}>
            <div class="bg-muted h-5 w-40"></div>
            <div class="bg-muted mt-3 h-3 w-full max-w-md"></div>
            <div class="border-foreground/10 mt-5 grid h-40 grid-cols-2 border-y">
              <div class="border-foreground/10 border-r"></div>
            </div>
          </div>
        {/if}
      </div>
    </ScrollArea.Root>

    {#if open}
      <StatsPath id={docoId} href={statsHref}>
        <div class="border-foreground/12 border-t px-5 py-3 sm:px-8">
          <a
            href={localizeHref(statsHref)}
            onclick={() => (open = false)}
            class="text-primary hover:text-primary/80 flex min-h-11 items-center justify-between gap-3 text-sm font-medium transition-colors"
          >
            {m.doco_stats_view_full()}
            <ArrowUpRight class="size-4" />
          </a>
        </div>
      </StatsPath>
    {/if}
  </Sheet.Content>
</Sheet.Root>
