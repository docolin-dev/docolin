<script lang="ts">
  import { onMount } from "svelte";
  import { geoMercator } from "d3-geo";
  import type { FeatureCollection, Geometry } from "geojson";
  import { Chart, GeoPath, Layer } from "layerchart";
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import { countryName } from "$lib/analytics/country-name";
  import { MAP_PLOT_HEIGHT } from "./stats-geometry";

  interface CountryProperties {
    code: string;
    name: string;
  }
  type CountryCollection = FeatureCollection<Geometry, CountryProperties>;

  let { rows }: { rows: { bucket: string; n: number }[] } = $props();

  let collection = $state<CountryCollection | null>(null);
  let failed = $state(false);
  let width = $state(0);
  let height = $state(0);
  let hoveredCode = $state<string | null>(null);
  const number = $derived(new Intl.NumberFormat(getLocale()));
  const counts = $derived(new Map(rows.map((row) => [row.bucket, row.n])));
  const maximum = $derived(Math.max(...rows.map((row) => row.n), 1));
  const minimum = $derived(Math.min(...rows.map((row) => row.n), maximum));
  const hoveredFeature = $derived(
    collection?.features.find((feature) => feature.properties.code === hoveredCode),
  );
  const hoveredCount = $derived(hoveredCode === null ? undefined : counts.get(hoveredCode));

  function fillColor(code: string): string {
    const count = counts.get(code);
    if (count === undefined) {
      return "color-mix(in oklab, var(--muted-foreground) 26%, var(--background))";
    }
    const range = maximum - minimum;
    const ratio = range === 0 ? 1 : (count - minimum) / range;
    const tint = Math.round(38 + ratio * 62);
    return `color-mix(in oklab, var(--chart-1) ${String(tint)}%, var(--muted-foreground))`;
  }

  onMount(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        // `credentials: "omit"` for the same reason `readPublicStats` sets it: a public, edge-cached
        // asset has no use for the session cookie, and sending one hands an identifier to a request
        // that cannot act on it.
        const response = await fetch("/data/world-countries.geojson", {
          credentials: "omit",
          signal: controller.signal,
        });
        if (!response.ok) {
          failed = true;
          return;
        }
        const world = (await response.json()) as CountryCollection;
        collection = {
          ...world,
          features: world.features.filter((feature) => feature.properties.code !== "AQ"),
        };
      } catch {
        if (!controller.signal.aborted) failed = true;
      }
    })();
    return () => {
      controller.abort();
    };
  });
</script>

<div
  class="border-foreground/12 bg-muted/20 relative mt-4 overflow-hidden border {MAP_PLOT_HEIGHT}"
  bind:clientWidth={width}
  bind:clientHeight={height}
>
  {#if collection !== null && width > 0 && height > 0}
    <div class="size-full" aria-hidden="true">
      <Chart geo={{ projection: geoMercator, fitGeojson: collection }} {width} {height}>
        <Layer type="svg">
          {#each collection.features as feature (feature.properties.code + feature.properties.name)}
            <GeoPath
              geojson={feature.geometry}
              fill={fillColor(feature.properties.code)}
              stroke="var(--background)"
              stroke-width={0.6}
              class="transition-[fill-opacity] duration-150"
              onpointerenter={() => (hoveredCode = feature.properties.code)}
              onpointerleave={() => (hoveredCode = null)}
            />
          {/each}
        </Layer>
      </Chart>
    </div>
    {#if hoveredFeature !== undefined}
      <div
        class="border-foreground/12 bg-background pointer-events-none absolute bottom-3 left-3 border px-3 py-2 text-xs"
      >
        <span class="text-foreground font-medium">
          {countryName(hoveredFeature.properties.code, getLocale())}
        </span>
        {#if hoveredCount !== undefined}
          <span class="text-muted-foreground ml-2 tabular-nums">{number.format(hoveredCount)}</span>
        {/if}
      </div>
    {/if}
  {:else if failed}
    <div class="text-muted-foreground flex size-full items-center justify-center px-6 text-sm">
      {m.stats_geography_map_unavailable()}
    </div>
  {:else}
    <div class="text-muted-foreground flex size-full items-center justify-center text-sm">
      {m.stats_geography_map_loading()}
    </div>
  {/if}
</div>

<!-- The plot is aria-hidden and its only label appears on hover, and this is the view the
     breakdown opens on, so without this a non-visual reader finds two toggle buttons and nothing
     else. The countries view beside it is already text. -->
<table class="sr-only">
  <caption>{m.stats_breakdown_countries()}</caption>
  <thead>
    <tr>
      <th scope="col">{m.stats_breakdown_countries()}</th>
      <th scope="col">{m.stats_metric_page_requests()}</th>
    </tr>
  </thead>
  <tbody>
    {#each rows as row (row.bucket)}
      <tr>
        <th scope="row">{countryName(row.bucket, getLocale())}</th>
        <td>{number.format(row.n)}</td>
      </tr>
    {/each}
  </tbody>
</table>
