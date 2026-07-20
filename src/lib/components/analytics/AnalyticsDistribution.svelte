<script lang="ts">
  import { getLocale } from "$paraglide/runtime";
  import { chartSeriesColor, chartSeriesColorsForKeys, orderedRampColor } from "$lib/chart-colors";
  import { percentOfTotal } from "$lib/analytics/percent";
  import { ScrollArea } from "$lib/components/ui/scroll-area";

  let {
    rows,
    order = [],
    formatBucket = (bucket: string) => bucket,
  }: {
    rows: { bucket: string; n: number }[];
    order?: readonly string[];
    formatBucket?: (bucket: string) => string;
  } = $props();

  const number = $derived(new Intl.NumberFormat(getLocale()));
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
  const total = $derived(sorted.reduce((sum, row) => sum + row.n, 0));
  const keyColors = $derived(chartSeriesColorsForKeys(rows.map((row) => row.bucket)));

  function colorFor(bucket: string, index: number): string {
    // An ordered breakdown ramps by its position in the ladder, not in the rows shown, so a
    // bucket keeps its shade when a quieter one beside it is withheld.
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
            {number.format(row.n)} · {percentOfTotal(row.n, total)}%
          </span>
        </div>
      </div>
    {/each}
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
            {percentOfTotal(row.n, total)}%
          </span>
        </div>
      {/each}
    </div>
  </ScrollArea>
</div>
