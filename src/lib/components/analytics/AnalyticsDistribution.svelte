<script lang="ts">
  import { getLocale } from "$paraglide/runtime";
  import { m } from "$paraglide/messages";
  import { chartSeriesColor, chartSeriesColorsForKeys, orderedRampColor } from "$lib/chart-colors";
  import { formatPercentOfTotal } from "$lib/analytics/percent";
  import { publishesRemainder } from "$lib/analytics/subject-stats";
  import { ScrollArea } from "$lib/components/ui/scroll-area";

  let {
    rows,
    total,
    order = [],
    formatBucket = (bucket: string) => bucket,
  }: {
    rows: { bucket: string; n: number }[];
    /** The denominator shares are taken against. Not the sum of `rows`; see BreakdownDistribution. */
    total: number;
    order?: readonly string[];
    formatBucket?: (bucket: string) => string;
  } = $props();

  const locale = $derived(getLocale());
  const number = $derived(new Intl.NumberFormat(locale));
  const sorted = $derived(
    [...rows].sort((a, b) => {
      const aIndex = order.indexOf(a.bucket);
      const bIndex = order.indexOf(b.bucket);
      if (aIndex !== -1 || bIndex !== -1) {
        if (aIndex === -1) return 1;
        if (bIndex === -1) return -1;
        return aIndex - bIndex;
      }
      return b.n - a.n;
    }),
  );
  // The unnamed gap. It always takes up its share of the bar, because the segments are flex-grow
  // weights and leaving it out would divide them among themselves: one bucket holding 25 of 49
  // would draw full width beside a label reading 51%.
  const remainder = $derived(Math.max(0, total - sorted.reduce((sum, row) => sum + row.n, 0)));
  // Naming what is in the gap is a different question from drawing it. A count below the floor
  // stays unnamed, because a ladder with a known vocabulary would otherwise say which bucket it
  // was: three of four scroll bands published beside "2 withheld" is the floor undone. The share
  // it occupies is already implied by the published percentages falling short of 100%.
  const withheld = $derived(publishesRemainder(remainder) ? remainder : 0);
  const keyColors = $derived(chartSeriesColorsForKeys(rows.map((row) => row.bucket)));

  function colorFor(bucket: string, index: number): string {
    // An ordered breakdown ramps by its position in the ladder, not in the rows shown.
    if (order.length > 0) {
      const step = order.indexOf(bucket);
      return orderedRampColor(step === -1 ? index : step, order.length);
    }
    return keyColors.get(bucket) ?? chartSeriesColor(index);
  }
</script>

<!-- Height is fixed only once these sit side by side, where a shared height keeps the grid rows
     aligned. Stacked on one column they take their content's height instead: a three-row
     breakdown in a 20rem box is mostly empty space with a scrollbar nobody needs. -->
<div class="mt-4 flex flex-col lg:h-80">
  <div class="flex h-2 gap-1" aria-hidden="true">
    {#each sorted as row, index (row.bucket)}
      <div class="group relative h-full min-w-0" style:flex-basis="0" style:flex-grow={row.n}>
        <div
          class="size-full rounded-sm"
          style:background-color={colorFor(row.bucket, index)}
        ></div>
        <div
          class="border-foreground/12 bg-background text-foreground pointer-events-none absolute bottom-full left-1/2 z-10 mb-2 hidden -translate-x-1/2 items-baseline gap-2 border px-2 py-1 text-xs whitespace-nowrap group-hover:flex"
        >
          <span class="font-medium">{formatBucket(row.bucket)}</span>
          <span class="text-muted-foreground tabular-nums">
            {number.format(row.n)} · {formatPercentOfTotal(row.n, total, locale)}
          </span>
        </div>
      </div>
    {/each}
    {#if remainder > 0}
      <div class="group relative h-full min-w-0" style:flex-basis="0" style:flex-grow={remainder}>
        <div class="bg-muted border-foreground/15 size-full rounded-sm border border-dashed"></div>
        {#if withheld > 0}
          <div
            class="border-foreground/12 bg-background text-foreground pointer-events-none absolute bottom-full left-1/2 z-10 mb-2 hidden -translate-x-1/2 items-baseline gap-2 border px-2 py-1 text-xs whitespace-nowrap group-hover:flex"
          >
            <span class="font-medium">{m.stats_breakdown_withheld()}</span>
            <span class="text-muted-foreground tabular-nums">
              {number.format(withheld)} · {formatPercentOfTotal(withheld, total, locale)}
            </span>
          </div>
        {/if}
      </div>
    {/if}
  </div>
  <ScrollArea class="mt-3 min-h-0 lg:flex-1">
    <div class="pr-4">
      {#each sorted as row, index (row.bucket)}
        <div
          class="grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-3 py-2 {index > 0
            ? 'border-foreground/10 border-t'
            : ''}"
        >
          <span class="text-foreground min-w-0 truncate text-sm">{formatBucket(row.bucket)}</span>
          <span class="text-muted-foreground text-sm tabular-nums">
            {number.format(row.n)}
          </span>
          <span class="text-muted-foreground w-12 text-right text-xs tabular-nums">
            {formatPercentOfTotal(row.n, total, locale)}
          </span>
        </div>
      {/each}
      {#if withheld > 0}
        <div
          class="border-foreground/10 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-3 border-t py-2"
        >
          <span class="text-muted-foreground min-w-0 truncate text-sm italic">
            {m.stats_breakdown_withheld()}
          </span>
          <span class="text-muted-foreground text-sm tabular-nums">
            {number.format(withheld)}
          </span>
          <span class="text-muted-foreground w-12 text-right text-xs tabular-nums">
            {formatPercentOfTotal(withheld, total, locale)}
          </span>
        </div>
      {/if}
    </div>
  </ScrollArea>
</div>
