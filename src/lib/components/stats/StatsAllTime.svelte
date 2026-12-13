<script lang="ts">
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import * as Popover from "$lib/components/ui/popover";
  import { statsDate, formatStatsRange } from "$lib/stats/chart-day";
  import { partial } from "$lib/stats/degradation";
  import type { PublicSubjectStats } from "$lib/stats/types";
  import UniqueReadersYearChart from "./UniqueReadersYearChart.svelte";

  let { stats }: { stats: PublicSubjectStats } = $props();
  const fmt = $derived(new Intl.NumberFormat(getLocale()));
  const totals = $derived(stats.totals);
  const headlines = $derived([
    [m.stats_reads(), totals.reads, "headlines"],
    [m.stats_views(), totals.pageViews, "headlines"],
    [m.stats_ai(), totals.aiFetches, "mcp"],
    [m.stats_actions(), totals.actions, "headlines"],
  ] as const);
  const years = $derived(stats.uniques.byYear);
  const annual = $derived(
    years.flatMap(({ year, result }) =>
      result.status === "published"
        ? [{ year, readers: result.count, incomplete: result.incomplete }]
        : [],
    ),
  );
  const coverage = $derived([
    [m.stats_settled(), stats.settledDaysTotal],
    [m.stats_incomplete(), stats.incompleteDaysTotal],
    [m.stats_lost(), stats.lostDaysTotal],
  ] as const);
</script>

<Popover.Root>
  <Popover.Trigger
    class="text-muted-foreground hover:text-foreground focus-visible:ring-ring data-[state=open]:text-foreground inline-flex min-h-11 shrink-0 items-center gap-1 text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none"
  >
    {m.stats_all_time()}<ChevronDown aria-hidden="true" class="size-4" />
  </Popover.Trigger>
  <Popover.Content
    align="end"
    collisionPadding={16}
    aria-label={m.stats_all_time()}
    class="max-h-[min(75dvh,36rem)] w-96 max-w-[calc(100vw-2rem)] gap-0 overflow-y-auto p-5 text-sm"
  >
    {#if stats.collectionStartDay}
      <p class="text-muted-foreground mb-4 text-xs tabular-nums">
        {stats.asOfDay
          ? formatStatsRange(stats.collectionStartDay, stats.asOfDay, getLocale())
          : m.stats_since({ day: statsDate(stats.collectionStartDay, getLocale()) })}
      </p>
    {/if}
    <dl class="grid gap-3">
      {#if years.length === 1}
        {@const { year, result } = years[0]}
        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <dt>{m.stats_metric_unique_readers()} · {year}</dt>
          <dd class="font-medium tabular-nums">
            {#if result.status === "published"}
              ≈{fmt.format(result.count)}
              {#if result.incomplete}<span class="text-muted-foreground text-xs"
                  >{m.stats_partial()}</span
                >{/if}
            {:else}
              {result.status === "below_floor" ? m.stats_floor() : m.stats_continuity()}
            {/if}
          </dd>
        </div>
      {/if}
      {#each headlines as [label, n, field] (label)}
        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <dt>{label}</dt>
          <dd class="font-medium tabular-nums">
            {#if partial(totals.degradedClasses, field)}
              <span aria-hidden="true">≥ {fmt.format(n)}</span><span class="sr-only"
                >{m.stats_minimum({ n: fmt.format(n) })}</span
              >
            {:else}
              {fmt.format(n)}
            {/if}
          </dd>
        </div>
      {/each}
    </dl>
    {#if years.length > 1}
      <h3 class="mt-6 mb-3 font-medium">{m.stats_unique_heading()}</h3>
      {#if annual.length}<UniqueReadersYearChart
          data={annual}
          label={m.stats_unique_heading()}
        />{/if}
      {#each years as { year, result } (year)}
        {#if result.status !== "published"}
          <p class="text-muted-foreground mt-2 text-sm">
            {year} · {result.status === "below_floor" ? m.stats_floor() : m.stats_continuity()}
          </p>
        {/if}
      {/each}
    {/if}
    <details class="text-muted-foreground border-foreground/12 mt-4 border-t text-sm">
      <summary class="hover:text-foreground w-fit cursor-pointer py-3">{m.stats_coverage()}</summary
      >
      <dl class="grid gap-2">
        {#each coverage as [label, n] (label)}
          <div class="flex justify-between gap-4">
            <dt>{label}</dt>
            <dd class="text-foreground tabular-nums">{fmt.format(n)}</dd>
          </div>
        {/each}
      </dl>
    </details>
  </Popover.Content>
</Popover.Root>
