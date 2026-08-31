<script lang="ts">
  import { onMount, type Component } from "svelte";
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import { countryName } from "$lib/analytics/country-name";
  import AnalyticsDistribution from "./AnalyticsDistribution.svelte";
  import { MAP_PLOT_HEIGHT } from "./stats-geometry";

  let { rows, total }: { rows: { bucket: string; n: number }[]; total: number } = $props();

  type View = "map" | "countries";
  let view = $state<View>("map");
  let CountryMap = $state<Component<{ rows: { bucket: string; n: number }[] }> | null>(null);
  let isMapAvailable = $state(true);
  // A failed chunk stops being offered rather than leaving a tab that only ever shows a skeleton.
  const views = $derived<View[]>(isMapAvailable ? ["map", "countries"] : ["countries"]);

  function formatCountry(country: string): string {
    return countryName(country, getLocale());
  }

  onMount(() => {
    void (async () => {
      try {
        CountryMap = (await import("./CountryMap.svelte")).default;
      } catch {
        // The ranked country list remains available if the optional map chunk fails.
        isMapAvailable = false;
        view = "countries";
      }
    })();
  });
</script>

<div class="border-foreground/12 mt-3 flex h-11 items-center border-b">
  <div class="flex h-11 gap-5" role="group" aria-label={m.stats_breakdown_countries()}>
    {#each views as option (option)}
      <button
        type="button"
        aria-pressed={view === option}
        class="relative h-11 text-xs font-medium tracking-wide uppercase transition-colors {view ===
        option
          ? 'text-foreground after:bg-foreground after:absolute after:right-0 after:bottom-0 after:left-0 after:h-px'
          : 'text-muted-foreground hover:text-foreground'}"
        onclick={() => (view = option)}
      >
        {option === "map" ? m.stats_geography_view_map() : m.stats_geography_view_countries()}
      </button>
    {/each}
  </div>
</div>

{#if view === "map" && CountryMap !== null}
  <CountryMap {rows} />
{:else if view === "map"}
  <div class="bg-muted/50 mt-4 animate-pulse {MAP_PLOT_HEIGHT}"></div>
{:else}
  <AnalyticsDistribution {rows} {total} formatBucket={formatCountry} />
{/if}
