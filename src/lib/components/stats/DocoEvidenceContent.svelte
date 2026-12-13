<script lang="ts">
  import type { Component, ComponentProps } from "svelte";
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import { statsDate } from "$lib/stats/chart-day";
  import { formatPercentOfTotal } from "$lib/stats/percent";
  import PublicStatsView from "$lib/components/stats/PublicStatsView.svelte";
  import { CHART_PLOT_HEIGHT } from "./stats-geometry";
  import type { PublicSubjectStats } from "$lib/stats/types";

  let {
    stats: analytics,
    unratedClass,
    scoreClass,
  }: { stats: PublicSubjectStats; unratedClass?: string; scoreClass?: string } = $props();
  const stats = $derived(analytics.evidence);
  const locale = $derived(getLocale());
  const number = $derived(new Intl.NumberFormat(locale));
  const outcomeRows = $derived(
    stats
      ? [
          {
            label: m.stats_verification_worked(),
            value: stats.outcomes.worked,
            color: "bg-chart-1",
          },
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
        ]
      : [],
  );
  // Unrated observations are stored too. They cannot draw a score line.
  const history = $derived(
    analytics.pangoHistory?.points.some((point) => point.score !== null)
      ? analytics.pangoHistory
      : null,
  );
  const hasHistory = $derived(!!history?.observedThroughDay);
  let ScoreChart = $state<Component<
    ComponentProps<typeof import("../doco/DocoStatsChart.svelte").default>
  > | null>(null);
  let chartFailed = $state(false);
  $effect(() => {
    if (!hasHistory || ScoreChart || chartFailed) return;
    void import("../doco/DocoStatsChart.svelte")
      .then((mod) => {
        ScoreChart = mod.default;
      })
      .catch(() => {
        chartFailed = true;
      });
  });
</script>

{#if stats?.latest.score === null && !stats.totalStamps && !hasHistory}
  <p class={["text-muted-foreground flex flex-wrap items-baseline gap-x-2 text-sm", unratedClass]}>
    <span>{m.stats_current_pango()}</span>
    <span aria-hidden="true">·</span>
    <span>{m.doco_pango_score_unrated()}</span>
  </p>
{:else if stats}
  {@const versionLabel =
    stats.latest.versionTag ?? m.stats_version_number({ number: stats.latest.versionNumber })}
  <section class={["border-foreground/12 @container border-b pb-8", scoreClass]}>
    <div
      class="grid min-w-0 gap-8 {hasHistory
        ? '@4xl:grid-cols-[minmax(17rem,1fr)_minmax(0,2fr)]'
        : ''}"
    >
      <div
        class={hasHistory
          ? "@4xl:border-foreground/12 min-w-0 @4xl:border-r @4xl:pr-8"
          : "grid min-w-0 gap-x-12 gap-y-6 @4xl:grid-cols-2"}
      >
        <div class="min-w-0">
          <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h2 class="text-xl font-semibold tracking-tight">{m.stats_current_pango()}</h2>
            <span class="text-muted-foreground text-sm wrap-anywhere">{versionLabel}</span>
          </div>
          <p class="mt-3 flex items-baseline gap-2 tabular-nums">
            {#if stats.latest.score === null}
              <span class="text-muted-foreground text-sm">{m.doco_pango_score_unrated()}</span>
            {:else}
              <span class="text-4xl font-semibold tracking-tight"
                >{number.format(stats.latest.score)}</span
              >
              <span class="text-muted-foreground text-sm">/ {number.format(1000)}</span>
            {/if}
          </p>
        </div>
        {#if stats.totalStamps}
          <div class:mt-6={hasHistory}>
            <div class="flex flex-wrap items-baseline justify-between gap-x-3">
              <h3 class="text-base font-medium">{m.stats_verification_heading()}</h3>
              <span class="font-medium tabular-nums">{number.format(stats.totalStamps)}</span>
            </div>
            <p class="text-muted-foreground mt-1 text-xs">{m.stats_confirmations_all_versions()}</p>
            <div class="mt-4 flex h-2 gap-1" aria-hidden="true">
              {#each outcomeRows.filter((row) => row.value > 0) as row (row.label)}
                <div
                  class="min-w-0 rounded-sm {row.color}"
                  style:flex-basis="0"
                  style:flex-grow={row.value}
                ></div>
              {/each}
            </div>
            <dl class="mt-3">
              {#each outcomeRows as row (row.label)}
                <div class="flex items-center justify-between gap-3 py-2 text-sm">
                  <dt class="flex items-center gap-2">
                    <span aria-hidden="true" class="size-2 shrink-0 rounded-full {row.color}"
                    ></span>{row.label}
                  </dt>
                  <dd class="flex items-baseline gap-3 tabular-nums">
                    {number.format(row.value)}
                    <span class="text-muted-foreground w-10 text-right text-xs"
                      >{formatPercentOfTotal(row.value, stats.totalStamps, locale)}</span
                    >
                  </dd>
                </div>
              {/each}
            </dl>
            <dl
              class="border-foreground/12 mt-3 flex flex-wrap gap-x-6 gap-y-2 border-t pt-4 text-sm"
            >
              {#each [{ source: m.stats_source_web(), n: stats.sources.web }, { source: m.stats_source_agent(), n: stats.sources.agent }] as { source, n } (source)}
                <div class="flex items-baseline gap-2">
                  <dt class="text-muted-foreground">{source}</dt>
                  <dd class="font-medium tabular-nums">
                    {number.format(n)}
                    <span class="sr-only">{formatPercentOfTotal(n, stats.totalStamps, locale)}</span
                    >
                  </dd>
                </div>
              {/each}
            </dl>
          </div>
        {/if}
      </div>
      {#if history?.observedThroughDay}
        <div class="min-w-0">
          <div class="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <h2 class="text-xl font-semibold tracking-tight">{m.doco_stats_score_history()}</h2>
            <span class="text-muted-foreground text-xs tabular-nums"
              >{m.stats_updated({ day: statsDate(history.observedThroughDay, locale) })}</span
            >
          </div>
          {#if ScoreChart !== null}
            <ScoreChart
              class="mt-1"
              history={history.points}
              missingDays={history.missingDays}
              versions={stats.versions}
              todayUtc={history.observedThroughDay}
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
          {:else if chartFailed}<p
              role="alert"
              class="text-destructive grid place-content-center text-sm {CHART_PLOT_HEIGHT}"
            >
              {m.stats_unavailable()}
            </p>
          {:else}
            <!-- Reserve the real chart height (control row + legend + plot + axis) so the
             section below does not jump when the lazy ScoreChart mounts. -->
            <div class="mt-1">
              <div class="mb-4 flex items-center justify-between gap-2 @sm:gap-3">
                <div
                  class="bg-muted/50 h-11 min-w-0 flex-1 motion-safe:animate-pulse sm:h-10 @sm:w-48 @sm:flex-none"
                ></div>
                <div class="bg-muted/50 h-11 w-32 motion-safe:animate-pulse sm:h-10 @sm:w-36"></div>
              </div>
              <div class="mb-3 h-12 @sm:h-5"></div>
              <div class="bg-muted/50 w-full motion-safe:animate-pulse {CHART_PLOT_HEIGHT}"></div>
              <div class="h-6"></div>
            </div>
          {/if}
          {#if history.missingDays.length}
            <details class="text-muted-foreground mt-2 text-xs">
              <summary class="hover:text-foreground min-h-11 cursor-pointer py-3"
                >{m.stats_missing()}</summary
              >
              <p>{history.missingDays.map((day) => statsDate(day, locale)).join(", ")}</p>
            </details>
          {/if}
        </div>
      {/if}
    </div>
  </section>
{/if}
<PublicStatsView stats={analytics} />
