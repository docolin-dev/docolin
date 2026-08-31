<script lang="ts">
  import { onMount, type Component, type ComponentProps } from "svelte";
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import { formatPercentOfTotal } from "$lib/analytics/percent";
  import PublicStatsView from "$lib/components/analytics/PublicStatsView.svelte";
  import { CHART_PLOT_HEIGHT } from "./stats-geometry";
  import type { DocoStatsResponse } from "$lib/analytics/public-stats";

  let { stats }: { stats: DocoStatsResponse } = $props();
  const locale = $derived(getLocale());
  const number = $derived(new Intl.NumberFormat(locale));
  const outcomeTotal = $derived(
    stats.outcomes.worked + stats.outcomes.workedWithCaveats + stats.outcomes.didNotWork,
  );
  const outcomeRows = $derived([
    { label: m.stats_verification_worked(), value: stats.outcomes.worked, color: "bg-chart-1" },
    {
      label: m.stats_verification_caveats(),
      value: stats.outcomes.workedWithCaveats,
      color: "bg-chart-2",
    },
    {
      label: m.stats_verification_failed(),
      value: stats.outcomes.didNotWork,
      color: "bg-chart-4",
    },
  ]);
  const sourceTotal = $derived(stats.sources.web + stats.sources.agent);
  const versionLabel = $derived(
    stats.latest.versionTag ?? m.stats_version_number({ number: stats.latest.versionNumber }),
  );
  const analyticsVersions = $derived(
    stats.versions.map((version) => ({
      versionId: version.versionId,
      label: version.versionTag ?? m.stats_version_number({ number: version.versionNumber }),
    })),
  );
  // Props taken from the component itself, not restated here. `import type` is erased, so this
  // still loads lazily, and a prop added to the chart cannot silently go unpassed.
  let ScoreChart = $state<Component<
    ComponentProps<typeof import("../doco/DocoStatsChart.svelte").default>
  > | null>(null);
  let VersionActivityChart = $state<Component<
    ComponentProps<typeof import("./PublicVersionActivityChart.svelte").default>
  > | null>(null);

  // Both charts, and every chart PublicStatsView loads for itself, are the same layerchart chunk.
  // Importing any one of them statically pulls it into this route's initial load and cancels every
  // other lazy boundary with it, for a chart below the fold.
  onMount(() => {
    if (stats.versions.length === 0) return;
    void (async () => {
      const [score, versionActivity] = await Promise.all([
        import("$lib/components/doco/DocoStatsChart.svelte").catch(() => null),
        import("./PublicVersionActivityChart.svelte").catch(() => null),
      ]);
      // The score, the outcome record and every figure remain readable when an optional
      // visualization cannot be fetched, so a failure here leaves the page as it is.
      ScoreChart = score?.default ?? null;
      VersionActivityChart = versionActivity?.default ?? null;
    })();
  });
</script>

<section>
  <header class="max-w-2xl">
    <h2 class="text-foreground text-xl font-semibold tracking-tight">
      {m.stats_verification_heading()}
    </h2>
    <p class="text-muted-foreground mt-2 text-sm leading-relaxed">
      {m.stats_verification_description()}
    </p>
  </header>

  <div class="border-foreground/12 mt-5 border-y">
    <div class="grid grid-cols-2">
      <div class="border-foreground/10 border-r px-4 py-5 sm:px-5">
        <p class="text-muted-foreground text-sm">{m.stats_current_pango()}</p>
        <p class="text-foreground mt-1 text-3xl font-semibold tracking-tight tabular-nums">
          {stats.latest.score ?? m.doco_pango_score_unrated()}
        </p>
        <p class="text-muted-foreground mt-2 text-xs">{versionLabel}</p>
      </div>
      <div class="px-4 py-5 sm:px-5">
        <p class="text-muted-foreground text-sm">{m.stats_total_confirmations()}</p>
        <p class="text-foreground mt-1 text-3xl font-semibold tracking-tight tabular-nums">
          {number.format(stats.totalStamps)}
        </p>
        <p class="text-muted-foreground mt-2 text-xs">{m.stats_confirmations_all_versions()}</p>
      </div>
    </div>

    <div class="border-foreground/10 border-t px-4 py-5 sm:px-5">
      <div class="flex h-3 gap-1" aria-hidden="true">
        {#each outcomeRows as row (row.label)}
          <div
            class="group relative h-full min-w-0"
            style:flex-basis="0"
            style:flex-grow={row.value}
          >
            <div class="size-full rounded-sm {row.color}"></div>
            <div
              class="border-foreground/12 bg-background text-foreground pointer-events-none absolute bottom-full left-1/2 z-10 mb-2 hidden -translate-x-1/2 items-baseline gap-2 border px-2 py-1 text-xs whitespace-nowrap group-hover:flex"
            >
              <span class="font-medium">{row.label}</span>
              <span class="text-muted-foreground tabular-nums">
                {number.format(row.value)} · {formatPercentOfTotal(row.value, outcomeTotal, locale)}
              </span>
            </div>
          </div>
        {/each}
      </div>
      <div class="mt-4 grid gap-3 sm:grid-cols-3">
        {#each outcomeRows as row (row.label)}
          <div class="flex items-baseline justify-between gap-3 sm:block">
            <p class="text-muted-foreground text-xs">{row.label}</p>
            <p class="text-foreground mt-1 font-medium tabular-nums">
              {number.format(row.value)}
              <span class="text-muted-foreground ml-1 text-xs font-normal">
                {formatPercentOfTotal(row.value, outcomeTotal, locale)}
              </span>
            </p>
          </div>
        {/each}
      </div>
    </div>

    <div class="border-foreground/10 grid grid-cols-2 border-t">
      <div class="border-foreground/10 border-r px-4 py-4 sm:px-5">
        <p class="text-muted-foreground text-xs">{m.stats_source_web()}</p>
        <p class="text-foreground mt-1 text-xl font-semibold tabular-nums">
          {number.format(stats.sources.web)}
          <span class="text-muted-foreground ml-1 text-xs font-normal">
            {formatPercentOfTotal(stats.sources.web, sourceTotal, locale)}
          </span>
        </p>
      </div>
      <div class="px-4 py-4 sm:px-5">
        <p class="text-muted-foreground text-xs">{m.stats_source_agent()}</p>
        <p class="text-foreground mt-1 text-xl font-semibold tabular-nums">
          {number.format(stats.sources.agent)}
          <span class="text-muted-foreground ml-1 text-xs font-normal">
            {formatPercentOfTotal(stats.sources.agent, sourceTotal, locale)}
          </span>
        </p>
      </div>
    </div>
  </div>

  <div class="mt-8">
    <div class="flex flex-wrap items-baseline justify-between gap-3">
      <div>
        <h3 class="text-foreground text-base font-medium">{m.doco_stats_score_history()}</h3>
        <p class="text-muted-foreground mt-1 text-xs">
          {m.stats_trajectory_all_versions()}
        </p>
      </div>
      <p class="text-muted-foreground text-xs">{m.stats_trajectory_sparse()}</p>
    </div>
    <div class="border-foreground/10 mt-4 border-y pt-3 pb-6">
      {#if stats.versions.length > 0 && ScoreChart !== null}
        <ScoreChart
          history={stats.history}
          versions={stats.versions}
          todayUtc={stats.todayUtc}
          versionFallback={(versionNumber: number) =>
            m.stats_version_number({ number: versionNumber })}
          unverifiedLabel={m.doco_pango_score_unrated()}
          allVersionsLabel={m.stats_version_compare_all()}
          filterLabel={m.stats_trajectory_filter_label()}
          compareCountLabel={(count: number) => m.stats_version_compare_count({ count })}
          noneVersionsLabel={m.stats_version_compare_none()}
          noneSelectedLabel={m.stats_version_compare_empty()}
          rangeLabel={m.stats_range_label()}
          rangeDaysSuffix={m.stats_range_days_suffix()}
          chartLabel={m.stats_trajectory_chart_label()}
          dateLabel={m.stats_chart_table_date()}
        />
      {:else if stats.versions.length > 0}
        <!-- Reserve the real chart height (control row + legend + plot + axis) so the
             section below does not jump when the lazy ScoreChart mounts. -->
        <div class="mt-1">
          <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div class="bg-muted/50 h-9 w-44 animate-pulse"></div>
            <div class="bg-muted/50 h-9 w-36 animate-pulse"></div>
          </div>
          <div class="mb-3 h-5"></div>
          <div class="bg-muted/50 w-full animate-pulse {CHART_PLOT_HEIGHT}"></div>
          <div class="h-6"></div>
        </div>
      {:else}
        <div class="text-muted-foreground flex min-h-24 items-center text-sm">
          {m.doco_stats_history_waiting()}
        </div>
      {/if}
    </div>
    {#if stats.history.length === 0}
      <p class="text-muted-foreground mt-3 text-xs leading-relaxed">
        {m.stats_trajectory_no_changes()}
      </p>
    {/if}
  </div>
</section>

<section class="mt-8">
  <header class="max-w-2xl">
    <h2 class="text-foreground text-xl font-semibold tracking-tight">
      {m.stats_analytics_heading()}
    </h2>
    <p class="text-muted-foreground mt-2 text-sm leading-relaxed">
      {m.stats_analytics_description()}
    </p>
  </header>
  <div class="mt-6">
    <PublicStatsView
      stats={stats.analytics}
      versions={analyticsVersions}
      {VersionActivityChart}
      scope="doco"
    />
  </div>
</section>
