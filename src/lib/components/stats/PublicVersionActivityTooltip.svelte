<script lang="ts">
  import { getChartContext, Tooltip as TooltipPrimitive } from "layerchart";
  import { getLocale } from "$paraglide/runtime";

  let {
    seriesKeys,
    view,
    totalLabel,
    showTotal,
    unavailableLabel,
    formatDay,
  }: {
    seriesKeys: string[];
    view: "bars" | "lines";
    totalLabel: string;
    showTotal: boolean;
    unavailableLabel: string;
    formatDay: (day: string) => string;
  } = $props();

  const chart = getChartContext();
  const number = $derived(new Intl.NumberFormat(getLocale()));
  const point = $derived(chart.tooltip.data as Record<string, unknown> | null);
  const day = $derived(typeof point?.day === "string" ? point.day : "");
  const isAvailable = $derived(point?.available === true);
  const series = $derived(
    chart.tooltip.series
      .filter((item) => item.value !== undefined && item.value !== null)
      .sort((a, b) => seriesKeys.indexOf(a.key) - seriesKeys.indexOf(b.key)),
  );
  const total = $derived(
    series.reduce((sum, item) => sum + (typeof item.value === "number" ? item.value : 0), 0),
  );
</script>

<TooltipPrimitive.Root variant="none">
  <div
    class="border-border/50 bg-background grid min-w-44 gap-2 border px-3 py-2 text-xs shadow-xl"
  >
    <p class="text-foreground font-medium tabular-nums">{formatDay(day)}</p>
    {#if isAvailable}
      <div class="grid gap-1.5">
        {#each series as item (item.key)}
          <div class="flex items-center justify-between gap-6">
            <span class="text-muted-foreground flex min-w-0 items-center gap-2">
              {#if view === "bars"}
                <span
                  class="size-2.5 shrink-0"
                  style:background-color={item.color}
                  aria-hidden="true"
                ></span>
              {:else}
                <span
                  class="w-4 shrink-0 border-t-2"
                  style:border-top-color={item.color}
                  aria-hidden="true"
                ></span>
              {/if}
              <span class="truncate">{item.label}</span>
            </span>
            <span class="text-foreground font-medium tabular-nums">
              {number.format(typeof item.value === "number" ? item.value : 0)}
            </span>
          </div>
        {/each}
      </div>
      {#if showTotal}
        <div class="border-border flex items-center justify-between gap-6 border-t pt-2">
          <span class="text-muted-foreground">{totalLabel}</span>
          <span class="text-foreground font-medium tabular-nums">{number.format(total)}</span>
        </div>
      {/if}
    {:else}
      <p class="text-muted-foreground max-w-56 leading-relaxed">{unavailableLabel}</p>
    {/if}
  </div>
</TooltipPrimitive.Root>
