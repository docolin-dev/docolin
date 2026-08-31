<script lang="ts">
  import { getLocale } from "$paraglide/runtime";
  import type { UniqueYear } from "$lib/analytics/subject-stats";
  import { chartSeriesColor } from "$lib/chart-colors";

  let { data, label }: { data: UniqueYear[]; label: string } = $props();

  const number = $derived(new Intl.NumberFormat(getLocale()));
  const maximum = $derived(Math.max(...data.map((item) => item.readers), 1));
</script>

<!-- A list, so the group's aria-label is exposed: it is not mapped on a generic container. The
     figures are already text; only the bar is hidden. -->
<ul class="flex h-28 items-end gap-4" aria-label={label}>
  {#each data as item (item.year)}
    <li class="flex w-20 flex-col items-center">
      <span class="text-foreground mb-2 text-sm font-medium tabular-nums">
        ≈{number.format(item.readers)}
      </span>
      <div class="flex h-14 w-full items-end" aria-hidden="true">
        <div
          class="w-full rounded-t-sm"
          style:background-color={chartSeriesColor(0)}
          style:height={`${String((item.readers / maximum) * 100)}%`}
        ></div>
      </div>
      <span class="text-muted-foreground mt-2 text-xs tabular-nums">{item.year}</span>
    </li>
  {/each}
</ul>
