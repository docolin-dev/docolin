<script lang="ts">
  import { getChartContext, Tooltip as TooltipPrimitive } from "layerchart";
  import { getLocale } from "$paraglide/runtime";

  let {
    seriesKeys,
    formatDay,
    emptyLabel,
  }: {
    seriesKeys: string[];
    formatDay: (day: string) => string;
    emptyLabel: string;
  } = $props();

  const chart = getChartContext();
  const number = $derived(new Intl.NumberFormat(getLocale()));
  const point = $derived(chart.tooltip.data as Record<string, unknown> | null);
  const day = $derived(typeof point?.day === "string" ? point.day : "");
  // A version with no score on this day, whether unpublished or not yet rated, is null and drops
  // out rather than reading as a zero. A real score of 0 is a score, and the line plots it.
  const series = $derived(
    chart.tooltip.series
      .filter((item) => typeof item.value === "number")
      .sort((a, b) => seriesKeys.indexOf(a.key) - seriesKeys.indexOf(b.key)),
  );
</script>

<TooltipPrimitive.Root variant="none">
  <div
    class="border-border/50 bg-background grid min-w-40 gap-2 border px-3 py-2 text-xs shadow-xl"
  >
    <p class="text-foreground font-medium tabular-nums">{formatDay(day)}</p>
    {#if series.length > 0}
      <div class="grid gap-1.5">
        {#each series as item (item.key)}
          <div class="flex items-center justify-between gap-6">
            <span class="text-muted-foreground flex min-w-0 items-center gap-2">
              <span
                class="w-4 shrink-0 border-t-2"
                style:border-top-color={item.color}
                aria-hidden="true"
              ></span>
              <span class="truncate">{item.label}</span>
            </span>
            <span class="text-foreground font-medium tabular-nums">
              {number.format(typeof item.value === "number" ? item.value : 0)}
            </span>
          </div>
        {/each}
      </div>
    {:else}
      <p class="text-muted-foreground">{emptyLabel}</p>
    {/if}
  </div>
</TooltipPrimitive.Root>
