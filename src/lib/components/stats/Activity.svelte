<script lang="ts">
  import { onMount, untrack, type Component, type ComponentProps } from "svelte";
  import ChartColumn from "@lucide/svelte/icons/chart-column";
  import ChartLine from "@lucide/svelte/icons/chart-line";
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import { chartDayFormatter, formatStatsRange } from "$lib/stats/chart-day";
  import { formatChangePercent } from "$lib/stats/percent";
  import {
    activity,
    signals,
    activitySeries,
    shortenedReaderStart,
    hasVersionActivity,
    versionActivity,
    chartState,
    type StatsRangeDays,
    type Signal,
  } from "$lib/stats/activity";
  import type { PublicSubjectStats } from "$lib/stats/types";
  import { versionColorMap, chartSeriesColor } from "$lib/chart-colors";
  import { prunedVersionIds } from "$lib/stats/version-selection";
  import VersionCompareSelect from "./VersionCompareSelect.svelte";
  import StatsActivityHeader from "./StatsActivityHeader.svelte";
  import { CHART_PLOT_HEIGHT, STATS_TILE_GRID_CLASS, statsTileClass } from "./stats-geometry";
  let { stats }: { stats: PublicSubjectStats } = $props();
  let rangeDays = $state<StatsRangeDays>(30);
  let selectedMetric = $state<Signal>(
    untrack(() =>
      stats.scope !== "doco" &&
      activitySeries(stats, 30, "uniqueReaders").some((day) => day.value !== null) &&
      stats.uniques.windows[30].status === "published"
        ? "uniqueReaders"
        : "reads",
    ),
  );
  let chartView = $state<"bars" | "lines">("bars");
  let ActivityChart = $state<Component<
    ComponentProps<typeof import("./PublicActivityChart.svelte").default>
  > | null>(null);
  let VersionChart = $state<Component<
    ComponentProps<typeof import("./PublicVersionActivityChart.svelte").default>
  > | null>(null);
  const versions = $derived(
    [...(stats.evidence?.versions ?? [])]
      .sort((a, b) => a.versionNumber - b.versionNumber)
      .map((v) => ({
        versionId: v.versionId,
        label: v.versionTag ?? m.stats_version_number({ number: v.versionNumber }),
      })),
  );
  const colors = $derived(versionColorMap(versions.map((v) => v.versionId)));
  const options = $derived(
    versions.map((v) => ({ ...v, color: colors.get(v.versionId) ?? chartSeriesColor(0) })),
  );
  let selectedIds = $state<string[]>(untrack(() => versions.map((v) => v.versionId)));
  $effect(() => {
    const kept = prunedVersionIds(selectedIds, versions);
    if (kept !== null) selectedIds = kept;
  });
  const versionDays = $derived(versionActivity(stats, rangeDays, selectedMetric));
  const compare = $derived(versions.length > 0 && hasVersionActivity(versionDays));
  let versionFailed = $state(false);
  let failed = $state(false);
  onMount(() => {
    if (stats.scope === "doco")
      void import("./PublicVersionActivityChart.svelte")
        .then((mod) => {
          VersionChart = mod.default;
        })
        .catch(() => {
          versionFailed = true;
        });
    void import("./PublicActivityChart.svelte")
      .then((mod) => {
        ActivityChart = mod.default;
      })
      .catch(() => {
        failed = true;
      });
  });
  const locale = $derived(getLocale()),
    number = $derived(new Intl.NumberFormat(locale));
  const labels = $derived({
    uniqueReaders: m.stats_metric_unique_readers(),
    reads: m.stats_reads(),
    pageViews: m.stats_views(),
    aiFetches: m.stats_ai(),
    actions: m.stats_actions(),
  });
  const selectedLabel = $derived(labels[selectedMetric]);
  const metricTotals = $derived(
    signals.map((key) => ({
      ...activity(stats, rangeDays, key),
      key,
      label: labels[key],
      approximate: key === "uniqueReaders",
    })),
  );
  const readerStart = $derived(shortenedReaderStart(stats, rangeDays));
  const chartData = $derived(activitySeries(stats, rangeDays, selectedMetric));
  const plotState = $derived(chartState(chartData, rangeDays));
  const isReaders = $derived(selectedMetric === "uniqueReaders");
  const rangeLabel = $derived(
    formatStatsRange(chartData.at(0)?.day, chartData.at(-1)?.day, locale),
  );
  const missingVersions = $derived(compare && versionDays.some((d) => d.versions === null));
  const hasGaps = $derived(
    chartData.length < rangeDays ||
      chartData.some((d) => d.partial || (d.value === null && !d.withheld)),
  );
</script>

<section class="@container" aria-labelledby="activity-heading">
  <StatsActivityHeader
    {stats}
    {rangeDays}
    asOfLabel={rangeLabel}
    onSelect={(days: StatsRangeDays) => {
      rangeDays = days;
    }}
  />

  <div class="mt-4">
    <div class={STATS_TILE_GRID_CLASS}>
      {#each metricTotals as metric, index (metric.key)}
        <button
          class="hover:bg-muted/40 focus-visible:ring-ring relative text-left transition-colors focus-visible:ring-2 focus-visible:outline-none {statsTileClass(
            index,
            signals.length,
          )} {selectedMetric === metric.key
            ? 'bg-muted/80 after:bg-foreground after:absolute after:inset-x-0 after:top-0 after:h-0.5'
            : ''}"
          onclick={() => (selectedMetric = metric.key)}
          aria-pressed={selectedMetric === metric.key}
        >
          <span
            class="block text-xs font-medium wrap-anywhere @3xl:tracking-wide @3xl:uppercase {selectedMetric ===
            metric.key
              ? 'text-foreground'
              : 'text-muted-foreground'}">{metric.label}</span
          >
          <span class="mt-1 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
            <span
              class="text-foreground min-w-0 text-xl font-semibold wrap-anywhere tabular-nums @sm:text-2xl"
            >
              {#if metric.value !== null}
                {#if metric.approximate}
                  <span class="text-muted-foreground">≈</span>{number.format(metric.value)}
                {:else if metric.incomplete}
                  <span aria-hidden="true">≥ {number.format(metric.value)}</span><span
                    class="sr-only">{m.stats_minimum({ n: number.format(metric.value) })}</span
                  >
                {:else}
                  {number.format(metric.value)}
                {/if}
              {:else}
                <span class="text-base font-normal">{m.stats_value_unavailable()}</span>
              {/if}
            </span>
            {#if metric.incomplete && metric.approximate}<span class="text-muted-foreground text-xs"
                >{m.stats_partial()}</span
              >{/if}
            {#if metric.approximate && readerStart}
              <span class="text-muted-foreground text-xs"
                >{m.stats_since({ day: chartDayFormatter(locale).format(readerStart) })}</span
              >
            {/if}
            {#if metric.change !== undefined}
              <span class="text-muted-foreground text-xs tabular-nums">
                {#if metric.change === null}
                  {m.stats_change_new()}
                {:else}
                  {formatChangePercent(metric.change, locale)}
                {/if}
                <!-- Real text, not an aria-label: a span is a generic element and cannot take a
                     name, so the context was being dropped rather than read after the figure. -->
                <span class="sr-only">{m.stats_change_previous()}</span>
              </span>
            {/if}
          </span>
        </button>
      {/each}
    </div>

    <div class="pt-4">
      <div
        class="mb-4 flex items-center gap-3 {compare || isReaders
          ? 'justify-between'
          : 'justify-end'}"
      >
        {#if compare}
          <VersionCompareSelect
            versions={options}
            bind:selected={selectedIds}
            label={m.stats_version_compare_label()}
            allLabel={m.stats_version_compare_all()}
            noneLabel={m.stats_version_compare_none()}
            countLabel={(count: number) => m.stats_version_compare_count({ count })}
          />
        {:else}
          <span aria-live="polite" class="sr-only">{selectedLabel}</span>
          {#if isReaders}
            <p class="text-muted-foreground max-w-lg min-w-0 text-xs leading-relaxed">
              {m.stats_daily_readers()}
            </p>
          {/if}
        {/if}

        <div
          class="border-foreground/12 inline-flex shrink-0 border"
          role="group"
          aria-label={m.stats_version_chart_view_label()}
        >
          <button
            type="button"
            class="focus-visible:inset-ring-ring h-11 min-w-11 px-3 text-xs transition-colors focus-visible:inset-ring-2 focus-visible:outline-none sm:h-10 pointer-coarse:h-11 {chartView ===
            'bars'
              ? 'bg-foreground text-background'
              : 'text-muted-foreground hover:text-foreground'}"
            aria-pressed={chartView === "bars"}
            onclick={() => (chartView = "bars")}
            ><ChartColumn aria-hidden="true" class="mx-auto size-4 @sm:hidden" /><span
              class="sr-only @sm:not-sr-only">{m.stats_version_chart_bars()}</span
            ></button
          >
          <button
            type="button"
            class="border-foreground/12 focus-visible:inset-ring-ring h-11 min-w-11 border-l px-3 text-xs transition-colors focus-visible:inset-ring-2 focus-visible:outline-none sm:h-10 pointer-coarse:h-11 {chartView ===
            'lines'
              ? 'bg-foreground text-background'
              : 'text-muted-foreground hover:text-foreground'}"
            aria-pressed={chartView === "lines"}
            onclick={() => (chartView = "lines")}
            ><ChartLine aria-hidden="true" class="mx-auto size-4 @sm:hidden" /><span
              class="sr-only @sm:not-sr-only">{m.stats_version_chart_lines()}</span
            ></button
          >
        </div>
      </div>
      <div class="grid min-w-0 grid-cols-[minmax(0,1fr)]">
        {#if compare && VersionChart}
          <VersionChart
            data={versionDays}
            {versions}
            {selectedIds}
            view={chartView}
            showTotal={true}
            chartLabel={selectedLabel + " · " + m.stats_version_views_heading()}
            totalLabel={m.stats_version_chart_total()}
            dateLabel={m.stats_chart_table_date()}
            unavailableLabel={m.stats_version_chart_private_bucket()}
            emptyLabel={versionDays.length < rangeDays
              ? m.stats_missing()
              : m.stats_version_chart_empty()}
            noneSelectedLabel={m.stats_version_compare_empty()}
            laterVersionsLabel={m.stats_version_chart_later_versions()}
          />
        {:else if !compare && ActivityChart}
          <ActivityChart
            data={chartData}
            label={selectedLabel}
            approximate={isReaders}
            emptyLabel={plotState === "plot"
              ? null
              : plotState === "incomplete"
                ? m.stats_missing()
                : plotState === "withheld"
                  ? m.stats_daily_unavailable()
                  : m.stats_activity_none_in_range()}
            view={chartView}
          />
        {:else if compare ? versionFailed : failed}
          <p
            role="alert"
            class="text-destructive grid place-content-center text-sm {CHART_PLOT_HEIGHT}"
          >
            {m.stats_unavailable()}
          </p>
        {:else}
          <div role="status" aria-label={m.stats_loading()} class="pb-6">
            {#if compare}<div class="mb-3 h-5"></div>{/if}
            <div class="bg-muted/50 motion-safe:animate-pulse {CHART_PLOT_HEIGHT}"></div>
          </div>
        {/if}
      </div>
      {#if hasGaps || missingVersions}
        <p class="text-muted-foreground mt-3 text-xs leading-relaxed">
          {#if missingVersions}{m.stats_version_views_description()}{:else if hasGaps}{m.stats_gap_hint()}{/if}
        </p>
      {/if}
    </div>
  </div>
</section>
