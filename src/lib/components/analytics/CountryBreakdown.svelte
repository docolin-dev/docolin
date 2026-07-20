<script lang="ts">
  import { onMount, type Component } from "svelte";
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import Info from "@lucide/svelte/icons/info";
  import * as Tooltip from "$lib/components/ui/tooltip";
  import AnalyticsDistribution from "./AnalyticsDistribution.svelte";

  let { rows }: { rows: { bucket: string; n: number }[] } = $props();

  type View = "map" | "countries";
  let view = $state<View>("map");
  let CountryMap = $state<Component<{ rows: { bucket: string; n: number }[] }> | null>(null);

  function formatCountry(country: string): string {
    return new Intl.DisplayNames([getLocale()], { type: "region" }).of(country) ?? country;
  }

  onMount(() => {
    void (async () => {
      try {
        CountryMap = (await import("./CountryMap.svelte")).default;
      } catch {
        // The ranked country list remains available if the optional map chunk fails.
        view = "countries";
      }
    })();
  });
</script>

<div class="border-foreground/12 flex h-11 items-center border-b">
  <div class="flex h-11 gap-5" role="tablist" aria-label={m.stats_breakdown_countries()}>
    {#each ["map", "countries"] as option (option)}
      <button
        type="button"
        role="tab"
        aria-selected={view === option}
        class="relative h-11 text-xs font-medium tracking-wide uppercase transition-colors {view ===
        option
          ? 'text-foreground after:bg-foreground after:absolute after:right-0 after:bottom-0 after:left-0 after:h-px'
          : 'text-muted-foreground hover:text-foreground'}"
        onclick={() => (view = option as View)}
      >
        {option === "map" ? m.stats_geography_view_map() : m.stats_geography_view_countries()}
      </button>
    {/each}
  </div>
  <Tooltip.Provider delayDuration={150}>
    <Tooltip.Root>
      <Tooltip.Trigger
        class="text-muted-foreground hover:text-foreground ml-auto inline-flex size-11 items-center justify-end transition-colors"
        aria-label={m.stats_breakdown_countries_description()}
      >
        <Info class="size-4" aria-hidden="true" />
      </Tooltip.Trigger>
      <Tooltip.Content side="top" class="max-w-72 text-center">
        {m.stats_breakdown_countries_description()}
      </Tooltip.Content>
    </Tooltip.Root>
  </Tooltip.Provider>
</div>

{#if view === "map" && CountryMap !== null}
  <CountryMap {rows} />
{:else if view === "map"}
  <div class="bg-muted/50 mt-4 h-72 animate-pulse sm:h-80"></div>
{:else}
  <AnalyticsDistribution {rows} formatBucket={formatCountry} />
{/if}
