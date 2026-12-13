<script lang="ts">
  import { getLocale } from "$paraglide/runtime";
  import { m } from "$paraglide/messages";
  import { chartSeriesColor, chartSeriesColorsForKeys, orderedRampColor } from "$lib/chart-colors";
  import { formatPercentOfTotal } from "$lib/stats/percent";
  import { ScrollArea } from "$lib/components/ui/scroll-area";

  let {
    class: className,
    rows,
    exact = false,
    order = [],
    formatBucket = (bucket: string) => bucket,
  }: {
    class?: string;
    rows: { bucket: string; n: number }[];
    exact?: boolean;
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
  // Segments compare published lower bounds. Only exact action totals have a known denominator.
  const total = $derived(rows.reduce((n, r) => n + r.n, 0));
  function amount(n: number): string {
    return exact ? number.format(n) : m.stats_minimum({ n: number.format(n) });
  }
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

<div class={className}>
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
            {amount(row.n)}
          </span>
        </div>
      </div>
    {/each}
  </div>
  <!-- The viewport inherits max-height from ScrollArea. Keep short lists in normal flow. -->
  <ScrollArea class="mt-3 @3xl:max-h-96">
    <div class="pr-2">
      {#each sorted as row, index (row.bucket)}
        <div
          class="grid {exact
            ? 'grid-cols-[minmax(0,1fr)_auto_auto]'
            : 'grid-cols-[minmax(0,1fr)_auto]'} items-baseline gap-3 py-2 {index > 0
            ? 'border-foreground/10 border-t'
            : ''}"
        >
          <span class="text-foreground flex min-w-0 items-center gap-2 text-sm">
            <span
              class="size-2 shrink-0 rounded-full"
              style:background-color={colorFor(row.bucket, index)}
              aria-hidden="true"
            ></span>
            <span class="wrap-anywhere">{formatBucket(row.bucket)}</span>
          </span>
          <span class="text-muted-foreground text-sm tabular-nums">
            {#if exact}{number.format(row.n)}{:else}
              <span aria-hidden="true">≥ {number.format(row.n)}</span><span class="sr-only"
                >{amount(row.n)}</span
              >
            {/if}
          </span>
          {#if exact}<span class="text-muted-foreground w-12 text-right text-xs tabular-nums">
              {formatPercentOfTotal(row.n, total, locale)}
            </span>{/if}
        </div>
      {/each}
    </div>
  </ScrollArea>
</div>
