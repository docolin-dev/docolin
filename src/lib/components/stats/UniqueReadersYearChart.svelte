<script lang="ts">
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  interface UniqueYear {
    year: number;
    readers: number;
    incomplete: boolean;
  }
  import { chartSeriesColor } from "$lib/chart-colors";

  let { data, label }: { data: UniqueYear[]; label: string } = $props();

  const number = $derived(new Intl.NumberFormat(getLocale()));
  const maximum = $derived(Math.max(...data.map((item) => item.readers), 1));
</script>

<!-- A list, so the group's aria-label is exposed: it is not mapped on a generic container. The
     figures are already text; only the bar is hidden. -->
<ul class="flex min-h-28 max-w-full items-end gap-4 overflow-x-auto" aria-label={label}>
  {#each data as item (item.year)}
    <li class="flex min-w-20 shrink-0 flex-col items-center">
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
      <span class="text-muted-foreground mt-2 text-xs tabular-nums"
        >{item.year}{#if item.incomplete}
          · {m.stats_partial()}{/if}</span
      >
    </li>
  {/each}
</ul>
