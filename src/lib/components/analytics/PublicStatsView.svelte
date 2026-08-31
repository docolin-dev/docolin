<script lang="ts">
  import { onMount, untrack, type Component, type ComponentProps } from "svelte";
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import UsersRound from "@lucide/svelte/icons/users-round";
  import SearchIcon from "@lucide/svelte/icons/search";
  import {
    KIND_BUCKET_OTHER,
    RANK_BUCKETS,
    READ_TIME_BUCKETS,
    REFERRER_HOST_METRIC,
    SCROLL_BUCKETS,
    type SearchSurface,
  } from "$lib/analytics/buckets";
  import { formatChangePercent, formatPercentOfTotal } from "$lib/analytics/percent";
  import { ACTION_EVENTS } from "$lib/analytics/reader-actions";
  import {
    COUNTRY_BREAKDOWN_METRIC,
    hasVersionActivity,
    PUBLIC_STATS_METRICS,
    READ_TIME_METRIC,
    SCROLL_DEPTH_METRIC,
    SEARCH_CLICK_RANK_METRIC,
    SEARCH_IMPRESSION_SURFACE_METRIC,
    SEARCH_RUN_SURFACE_METRIC,
    TAB_CHOICE_METRIC,
    type BreakdownDistribution,
    type PublicStatsMetric,
    type StatsRangeDays,
    type PublicSubjectStats,
  } from "$lib/analytics/subject-stats";
  import { prunedVersionIds } from "$lib/analytics/version-selection";
  import { chartDayFormatter, formatChartDay } from "$lib/analytics/chart-day";
  import { chartSeriesColor, versionColorMap } from "$lib/chart-colors";
  import AnalyticsDistribution from "./AnalyticsDistribution.svelte";
  import StatsActivityHeader from "./StatsActivityHeader.svelte";
  import { CHART_PLOT_HEIGHT, STATS_TILE_GRID_CLASS, statsTileClass } from "./stats-geometry";
  import CountryBreakdown from "./CountryBreakdown.svelte";
  import StatsEmptyNotice from "./StatsEmptyNotice.svelte";
  import StatsTrustFooter from "./StatsTrustFooter.svelte";
  import VersionCompareSelect from "./VersionCompareSelect.svelte";

  type VersionActivityChartComponent = Component<{
    data: PublicSubjectStats["dailyVersions"]["pageRequests"];
    versions: { versionId: string; label: string }[];
    selectedIds: string[];
    chartLabel: string;
    view: "bars" | "lines";
    showTotal: boolean;
    totalLabel: string;
    dateLabel: string;
    unavailableLabel: string;
    emptyLabel: string;
    noneSelectedLabel: string;
    note: string;
    laterVersionsLabel: string;
  }>;

  let {
    stats,
    versions = [],
    VersionActivityChart = null,
    scope,
  }: {
    stats: PublicSubjectStats;
    versions?: { versionId: string; label: string }[];
    VersionActivityChart?: VersionActivityChartComponent | null;
    scope: "site" | "project" | "doco";
  } = $props();

  const uniqueReaders = $derived(stats.uniqueYears);

  // Reads, not unique readers: a daily unique count is withheld below the floor, so for most
  // docos the unique chart is empty on arrival even though the window tile above it has a
  // figure. Reads are exact every day and make the first chart a reader sees a real one.
  let selectedMetric = $state<PublicStatsMetric>("reads");
  let rangeDays = $state<StatsRangeDays>(30);
  let chartView = $state<"bars" | "lines">("bars");
  // Props taken from the components themselves, not restated here. `import type` is erased, so
  // these still load lazily, and a prop added to a chart cannot silently go unpassed.
  let ActivityChart = $state<Component<
    ComponentProps<typeof import("./PublicActivityChart.svelte").default>
  > | null>(null);
  let UniqueReadersYearChart = $state<Component<
    ComponentProps<typeof import("./UniqueReadersYearChart.svelte").default>
  > | null>(null);

  const locale = $derived(getLocale());
  const number = $derived(new Intl.NumberFormat(locale));
  const statsDay = $derived(chartDayFormatter(locale));

  function formatStatsDay(day: string): string {
    return formatChartDay(day, statsDay);
  }
  const metricLabels: Record<PublicStatsMetric, () => string> = {
    uniqueReaders: m.stats_metric_unique_readers,
    reads: m.stats_metric_reads,
    pageRequests: m.stats_metric_page_requests,
    aiFetches: m.stats_metric_ai_fetches,
    actions: m.stats_metric_actions,
  };
  const metrics = $derived(
    PUBLIC_STATS_METRICS.map((key) => ({
      key,
      label: metricLabels[key](),
      // The unique figure is an HLL estimate; every other metric is an exact count.
      approximate: key === "uniqueReaders",
    })),
  );
  const selectedLabel = $derived(
    metrics.find((metric) => metric.key === selectedMetric)?.label ??
      m.stats_metric_unique_readers(),
  );
  const versionColors = $derived(versionColorMap(versions.map((version) => version.versionId)));
  const compareVersions = $derived(
    versions.map((version) => ({
      ...version,
      color: versionColors.get(version.versionId) ?? chartSeriesColor(0),
    })),
  );

  let selectedVersionIds = $state<string[]>(
    untrack(() => versions.map((version) => version.versionId)),
  );
  $effect(() => {
    const kept = prunedVersionIds(selectedVersionIds, versions);
    if (kept !== null) selectedVersionIds = kept;
  });

  const currentDays = $derived(stats.daily.slice(-rangeDays));
  const currentVersionDays = $derived(stats.dailyVersions[selectedMetric].slice(-rangeDays));
  // The version split is withheld far more often than it is shown: a doco under the floor has
  // none at all, and a day is withheld unless every version on it clears the floor on its own, so
  // a doco whose traffic is spread across two versions is withheld even when it is busy. Falling
  // back to the plain series shows the same metric the tile above already states exactly, instead
  // of an empty box beside a tile reading 500.
  const showsVersionChart = $derived(
    scope === "doco" && versions.length > 0 && hasVersionActivity(currentVersionDays),
  );
  const previousDays = $derived(stats.daily.slice(-rangeDays * 2, -rangeDays));
  const uniqueWindow = $derived(stats.uniqueWindows.find((window) => window.days === rangeDays));
  const isUniqueWindowClamped = $derived(
    uniqueWindow !== undefined && uniqueWindow.coversDays < rangeDays,
  );
  const chartData = $derived(
    currentDays.map((point) => ({
      day: point.day,
      value: point[selectedMetric],
    })),
  );
  const metricTotals = $derived(
    metrics.map((metric) => {
      // Bound to a local so the narrowing survives into the reduce callbacks below, where only
      // the exact-count metrics remain and a day's figure is therefore never null.
      const key = metric.key;
      const value =
        key === "uniqueReaders"
          ? (uniqueWindow?.readers ?? 0)
          : currentDays.reduce((sum, point) => sum + point[key], 0);
      const previousValue =
        key === "uniqueReaders"
          ? (uniqueWindow?.previousReaders ?? 0)
          : previousDays.reduce((sum, point) => sum + point[key], 0);
      // The published unique figure is the window union, floored at k. Show it only when the
      // window itself clears the floor (a low-daily doco can still have a publishable union).
      const isAvailable =
        metric.key !== "uniqueReaders" || typeof uniqueWindow?.readers === "number";
      const isPreviousAvailable =
        metric.key !== "uniqueReaders" || typeof uniqueWindow?.previousReaders === "number";
      return {
        ...metric,
        value,
        isAvailable,
        change:
          isAvailable && isPreviousAvailable
            ? previousValue === 0
              ? value === 0
                ? 0
                : null
              : (value - previousValue) / previousValue
            : undefined,
      };
    }),
  );
  const actionLabels: Record<(typeof ACTION_EVENTS)[number], () => string> = {
    code_copy: m.stats_action_code_copy,
    markdown_copy: m.stats_action_markdown_copy,
    raw_view: m.stats_action_raw_view,
    page_edit: m.stats_action_page_edit,
    source_view: m.stats_action_source_view,
    discussion_open: m.stats_action_discussion_open,
    chart_copy: m.stats_action_chart_copy,
    page_next: m.stats_action_page_next,
    page_prev: m.stats_action_page_prev,
  };
  // Why a grid has nothing in it, or null when it has something.
  function emptyGridNotice(
    sections: readonly unknown[],
    absent: { title: string; body: string },
  ): { title: string; body: string } | null {
    if (sections.length > 0) return null;
    // A withheld section is kept and says so itself, so an empty grid means the subject floor
    // nulled everything, not that a row fell short.
    return stats.breakdowns === null
      ? {
          title: m.stats_breakdowns_private_title(),
          body: m.stats_breakdowns_private({ count: stats.breakdownThreshold }),
        }
      : absent;
  }
  // `withCheckedHost` collapses every host that has not earned a name onto one sentinel, which is
  // a bucket key and not a label: rendered as-is a reader sees a shouty "OTHER" among hostnames.
  const withNamedOther = (from: BreakdownDistribution): BreakdownDistribution => ({
    total: from.total,
    rows: from.rows.map((row) =>
      row.bucket === KIND_BUCKET_OTHER
        ? { ...row, bucket: m.stats_breakdown_referrer_other() }
        : row,
    ),
  });
  const EMPTY_DISTRIBUTION: BreakdownDistribution = { total: 0, rows: [] };
  function distributionOf(metric: string): BreakdownDistribution {
    return stats.breakdowns?.[metric] ?? EMPTY_DISTRIBUTION;
  }

  // The reader actions are stored as separate metrics and folded into one "actions" tile; this
  // splits the all-time total back out as a distribution, like the other breakdowns.
  const actionsSection = $derived.by(() => {
    // Built from plain totals, which are never floored, so every action is accounted for and the
    // distribution's total is simply their sum.
    const rows = ACTION_EVENTS.map((event) => ({
      bucket: actionLabels[event](),
      n: stats.totals[event] ?? 0,
    })).filter((action) => action.n > 0);
    return {
      label: m.stats_breakdown_actions(),
      description: m.stats_breakdown_actions_description(),
      // No metric name: this one is summed from plain totals, which the floor never touches, so it
      // can never be withheld and must not be looked up among the metrics that were.
      metric: "",
      distribution: { total: rows.reduce((sum, row) => sum + row.n, 0), rows },
      order: [] as readonly string[],
      view: "distribution" as const,
    };
  });
  // Only the site counts search runs: a run names no doco. A project or a doco reports what its
  // own pages did inside results instead, impressions and the opens they earned.
  const searchRuns = $derived(stats.totals.search_run ?? 0);
  const searchImpressions = $derived(stats.totals.search_impression ?? 0);
  const searchClicks = $derived(stats.totals.search_click ?? 0);
  const countsSearchRuns = $derived(scope === "site");
  const hasSearchData = $derived(countsSearchRuns ? searchRuns > 0 : searchImpressions > 0);
  const searchFigures = $derived(
    countsSearchRuns
      ? [
          { label: m.stats_search_metric_searches(), value: searchRuns },
          { label: m.stats_search_metric_impressions(), value: searchImpressions },
          { label: m.stats_search_metric_clicks(), value: searchClicks },
        ]
      : [
          { label: m.stats_search_metric_impressions(), value: searchImpressions },
          { label: m.stats_search_metric_clicks(), value: searchClicks },
        ],
  );
  const zeroRate = $derived(
    formatPercentOfTotal(stats.totals.search_zero ?? 0, searchRuns, locale),
  );
  // Keyed on SEARCH_SURFACES so a new surface must be labelled here, but looked up loosely:
  // the bucket is whatever the rollup stored, and an unknown one falls back to its raw name.
  const surfaceLabels: Record<SearchSurface, () => string> = {
    palette: m.stats_search_surface_palette,
    hero: m.stats_search_surface_hero,
    search: m.stats_search_surface_search,
    mcp: m.stats_search_surface_mcp,
  };
  const searchSections = $derived.by(() => {
    if (stats.breakdowns === null) return [];
    const surfaceMetric = countsSearchRuns
      ? SEARCH_RUN_SURFACE_METRIC
      : SEARCH_IMPRESSION_SURFACE_METRIC;
    return [
      {
        label: countsSearchRuns ? m.stats_search_by_surface() : m.stats_search_found_by(),
        description: countsSearchRuns
          ? m.stats_search_by_surface_description()
          : scope === "project"
            ? m.stats_search_found_by_project_description()
            : m.stats_search_found_by_description(),
        metric: surfaceMetric,
        distribution: distributionOf(surfaceMetric),
        order: [] as readonly string[],
        formatBucket: (bucket: string) =>
          (surfaceLabels as Partial<Record<string, () => string>>)[bucket]?.() ?? bucket,
      },
      {
        label: m.stats_search_rank(),
        description: m.stats_search_rank_description(),
        metric: SEARCH_CLICK_RANK_METRIC,
        distribution: distributionOf(SEARCH_CLICK_RANK_METRIC),
        order: RANK_BUCKETS as readonly string[],
        formatBucket: (bucket: string) => bucket,
      },
    ].filter(isVisible);
  });
  // Only two of these are scope-specific: a country split names no doco, so it is published at
  // site and project scope only, and tab choices belong to a doco's own content. The rest are the
  // same section wherever they appear, so one list serves every scope and a changed description or
  // order reaches all of them at once.
  // A section the floor emptied is KEPT, so it can say so.
  const withheld = $derived(new Set(stats.withheldMetrics));
  const isVisible = (section: { metric: string; distribution: BreakdownDistribution }): boolean =>
    section.distribution.rows.length > 0 || withheld.has(section.metric);
  const breakdownSections = $derived.by(() => {
    if (stats.breakdowns === null) return [];
    const isDoco = scope === "doco";
    return [
      ...(isDoco
        ? []
        : [
            {
              label: m.stats_breakdown_countries(),
              description: m.stats_breakdown_countries_description(),
              metric: COUNTRY_BREAKDOWN_METRIC,
              distribution: distributionOf(COUNTRY_BREAKDOWN_METRIC),
              order: [] as readonly string[],
              view: "countries" as const,
            },
          ]),
      {
        label: m.stats_breakdown_scroll(),
        description: m.stats_breakdown_scroll_description(),
        metric: SCROLL_DEPTH_METRIC,
        distribution: distributionOf(SCROLL_DEPTH_METRIC),
        order: SCROLL_BUCKETS as readonly string[],
        view: "distribution" as const,
      },
      {
        label: m.stats_breakdown_read_time(),
        description: m.stats_breakdown_read_time_description(),
        metric: READ_TIME_METRIC,
        distribution: distributionOf(READ_TIME_METRIC),
        order: READ_TIME_BUCKETS as readonly string[],
        view: "distribution" as const,
      },
      ...(isDoco
        ? [
            {
              label: m.stats_breakdown_tabs(),
              description: m.stats_breakdown_tabs_description(),
              metric: TAB_CHOICE_METRIC,
              distribution: distributionOf(TAB_CHOICE_METRIC),
              order: [] as readonly string[],
              view: "distribution" as const,
            },
          ]
        : []),
      {
        label: m.stats_breakdown_referrers(),
        description: m.stats_breakdown_referrers_description(),
        metric: REFERRER_HOST_METRIC,
        distribution: withNamedOther(distributionOf(REFERRER_HOST_METRIC)),
        order: [] as readonly string[],
        view: "distribution" as const,
      },
      actionsSection,
    ].filter(isVisible);
  });
  const noBreakdowns = $derived(
    emptyGridNotice(breakdownSections, {
      title: m.stats_breakdowns_empty_title(),
      body: m.stats_breakdowns_empty(),
    }),
  );
  const noSearchBreakdowns = $derived(
    emptyGridNotice(searchSections, {
      title: m.stats_search_empty_title(),
      body: m.stats_search_empty(),
    }),
  );
  onMount(() => {
    void (async () => {
      try {
        ActivityChart = (await import("./PublicActivityChart.svelte")).default;
        UniqueReadersYearChart = (await import("./UniqueReadersYearChart.svelte")).default;
      } catch {
        // Totals and the complete daily series remain readable if the optional
        // visualization chunk fails at the network boundary.
      }
    })();
  });
</script>

<section class="@container" aria-labelledby="activity-heading">
  <StatsActivityHeader
    {rangeDays}
    asOfLabel={stats.asOfDay === null ? null : formatStatsDay(stats.asOfDay)}
    onSelect={(days: StatsRangeDays) => {
      rangeDays = days;
    }}
  />

  <div class="mt-5">
    <div class={STATS_TILE_GRID_CLASS}>
      {#each metricTotals as metric, index (metric.key)}
        <button
          class="group/tile hover:bg-muted/40 focus-visible:ring-ring relative text-left transition-colors focus-visible:ring-2 focus-visible:outline-none {statsTileClass(
            index,
            metrics.length,
          )} {selectedMetric === metric.key
            ? 'bg-muted/80 after:bg-foreground after:absolute after:inset-x-0 after:top-0 after:h-0.5'
            : ''}"
          onclick={() => (selectedMetric = metric.key)}
          aria-pressed={selectedMetric === metric.key}
        >
          <span
            class="block text-xs font-medium tracking-wide uppercase {selectedMetric === metric.key
              ? 'text-foreground'
              : 'text-muted-foreground'}">{metric.label}</span
          >
          <span class="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span class="text-foreground text-2xl font-semibold tabular-nums">
              {#if metric.isAvailable}
                {#if metric.approximate}
                  <span class="group/estimate relative">
                    <span class="text-muted-foreground">≈</span>{number.format(metric.value)}
                    <!-- Anchored to whichever tile edge is inside the viewport, and never wider
                         than the viewport: a tile is half the screen on a phone, so a fixed 16rem
                         panel hanging off the right column left the page by up to 96px. -->
                    <span
                      class="border-foreground/12 bg-background text-muted-foreground pointer-events-none absolute top-full z-20 mt-2 hidden w-[min(16rem,calc(100vw-3rem))] border px-3 py-2 text-xs leading-relaxed font-normal tracking-normal normal-case group-focus-within/tile:block group-hover/estimate:block @3xl:right-auto @3xl:left-0 {index %
                        2 ===
                      1
                        ? 'right-0'
                        : 'left-0'}"
                    >
                      {m.stats_estimate_tooltip()}
                      {#if isUniqueWindowClamped}
                        {m.stats_unique_window_clamped()}
                      {/if}
                    </span>
                  </span>
                {:else}
                  {number.format(metric.value)}
                {/if}
              {:else}
                <span class="text-base font-normal">{m.stats_value_unavailable()}</span>
              {/if}
            </span>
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

    <div class="border-foreground/12 border-b pt-5 pb-6">
      <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
        {#if showsVersionChart}
          <VersionCompareSelect
            versions={compareVersions}
            bind:selected={selectedVersionIds}
            label={m.stats_version_compare_label()}
            allLabel={m.stats_version_compare_all()}
            noneLabel={m.stats_version_compare_none()}
            countLabel={(count: number) => m.stats_version_compare_count({ count })}
            triggerClass="h-11 sm:h-9 min-w-44"
          />
        {:else}
          <span></span>
        {/if}
        <div
          class="border-foreground/12 inline-flex border"
          role="group"
          aria-label={m.stats_version_chart_view_label()}
        >
          <button
            type="button"
            class="focus-visible:inset-ring-ring h-11 px-3 text-xs transition-colors focus-visible:inset-ring-2 focus-visible:outline-none sm:h-9 {chartView ===
            'bars'
              ? 'bg-foreground text-background'
              : 'text-muted-foreground hover:text-foreground'}"
            aria-pressed={chartView === "bars"}
            onclick={() => (chartView = "bars")}>{m.stats_version_chart_bars()}</button
          >
          <button
            type="button"
            class="border-foreground/12 focus-visible:inset-ring-ring h-11 border-l px-3 text-xs transition-colors focus-visible:inset-ring-2 focus-visible:outline-none sm:h-9 {chartView ===
            'lines'
              ? 'bg-foreground text-background'
              : 'text-muted-foreground hover:text-foreground'}"
            aria-pressed={chartView === "lines"}
            onclick={() => (chartView = "lines")}>{m.stats_version_chart_lines()}</button
          >
        </div>
      </div>

      <div class="grid min-w-0 grid-cols-[minmax(0,1fr)]">
        {#if showsVersionChart}
          {#if VersionActivityChart !== null}
            <VersionActivityChart
              data={currentVersionDays}
              {versions}
              selectedIds={selectedVersionIds}
              view={chartView}
              showTotal={selectedMetric !== "uniqueReaders"}
              chartLabel={m.stats_version_views_heading()}
              totalLabel={m.stats_version_chart_total()}
              dateLabel={m.stats_version_chart_date()}
              unavailableLabel={m.stats_version_chart_private_bucket()}
              emptyLabel={m.stats_version_chart_empty()}
              noneSelectedLabel={m.stats_version_compare_empty()}
              note={selectedMetric === "uniqueReaders"
                ? m.stats_version_unique_readers_description()
                : m.stats_version_views_description()}
              laterVersionsLabel={m.stats_version_chart_later_versions()}
            />
          {:else}
            <!-- Reserve legend + plot + axis + note so the sections below hold still. -->
            <div>
              <div class="mb-3 h-5"></div>
              <div class="bg-muted/50 w-full animate-pulse {CHART_PLOT_HEIGHT}"></div>
              <div class="h-6"></div>
              <div class="mt-3 h-4"></div>
            </div>
          {/if}
        {:else if ActivityChart !== null}
          <ActivityChart
            data={chartData}
            label={selectedLabel}
            emptyLabel={selectedMetric === "uniqueReaders"
              ? m.stats_unique_daily_empty()
              : stats.asOfDay === null
                ? m.stats_activity_empty()
                : m.stats_activity_none_in_range()}
            view={chartView}
          />
        {:else}
          <div>
            <div class="bg-muted/50 w-full animate-pulse {CHART_PLOT_HEIGHT}"></div>
            <div class="h-6"></div>
          </div>
        {/if}
      </div>
    </div>
  </div>
</section>

<!-- The heading and the note stay when there is nothing to plot. This section and Breakdowns below
     are gated by the same condition, a year past the reader floor, and a section that vanishes
     while its sibling explains itself reads as a bug in the page rather than as a floor. -->
<section class="mt-8">
  <div class="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
    <div class="max-w-xl">
      <h3 class="text-foreground text-base font-medium">{m.stats_unique_heading()}</h3>
      <p class="text-muted-foreground mt-2 text-xs leading-relaxed">
        {m.stats_unique_year_note()}
      </p>
    </div>
    {#if uniqueReaders.length > 0}
      {#if UniqueReadersYearChart !== null}
        <UniqueReadersYearChart data={uniqueReaders} label={m.stats_metric_unique_readers()} />
      {:else}
        <div class="bg-muted/50 h-28 w-44 animate-pulse"></div>
      {/if}
    {/if}
  </div>
  {#if uniqueReaders.length === 0}
    <StatsEmptyNotice
      title={m.stats_breakdowns_private_title()}
      body={m.stats_unique_year_private({ count: stats.breakdownThreshold })}
      icon={UsersRound}
    />
  {/if}
</section>

<section class="border-foreground/12 mt-8 border-t pt-8">
  <h3 class="text-foreground text-xl font-semibold tracking-tight">
    {countsSearchRuns ? m.stats_search_heading() : m.stats_search_found_heading()}
  </h3>
  <p class="text-muted-foreground mt-2 max-w-2xl text-sm leading-relaxed">
    {#if countsSearchRuns}
      {m.stats_search_description()}
    {:else if scope === "project"}
      {m.stats_search_found_project_description()}
    {:else}
      {m.stats_search_found_description()}
    {/if}
  </p>

  {#if !hasSearchData}
    <StatsEmptyNotice
      title={m.stats_search_empty_title()}
      body={m.stats_search_empty()}
      icon={SearchIcon}
    />
  {:else}
    <div
      class="border-foreground/12 mt-5 grid grid-cols-2 border {countsSearchRuns
        ? '@3xl:grid-cols-4'
        : '@3xl:grid-cols-2'}"
    >
      {#each searchFigures as figure, index (figure.label)}
        <div
          class="min-h-20 px-4 py-4 sm:px-5 {index % 2 === 0
            ? 'border-foreground/10 border-r @3xl:border-r-0'
            : ''} {countsSearchRuns && index < 2
            ? 'border-foreground/10 border-b @3xl:border-b-0'
            : ''} {index > 0 ? '@3xl:border-foreground/10 @3xl:border-l' : ''}"
        >
          <span class="text-muted-foreground block text-xs font-medium tracking-wide uppercase">
            {figure.label}
          </span>
          <span class="text-foreground mt-1 block text-2xl font-semibold tabular-nums">
            {number.format(figure.value)}
          </span>
        </div>
      {/each}
      {#if countsSearchRuns}
        <div class="@3xl:border-foreground/10 min-h-20 px-4 py-4 sm:px-5 @3xl:border-l">
          <span class="text-muted-foreground block text-xs font-medium tracking-wide uppercase">
            {m.stats_search_metric_zero_rate()}
          </span>
          <span class="text-foreground mt-1 block text-2xl font-semibold tabular-nums">
            {zeroRate}
          </span>
        </div>
      {/if}
    </div>

    {#if noSearchBreakdowns !== null}
      <StatsEmptyNotice
        title={noSearchBreakdowns.title}
        body={noSearchBreakdowns.body}
        icon={UsersRound}
      />
    {:else}
      <div class="mt-6 grid gap-x-12 gap-y-10 lg:grid-cols-2">
        {#each searchSections as section (section.label)}
          <div>
            <h4 class="text-foreground text-base font-medium">{section.label}</h4>
            <p class="text-muted-foreground mt-1 text-xs">{section.description}</p>
            {#if section.distribution.rows.length === 0}
              <p class="text-muted-foreground mt-4 text-sm">
                {m.stats_breakdown_section_withheld()}
              </p>
            {:else}
              <AnalyticsDistribution
                rows={section.distribution.rows}
                total={section.distribution.total}
                order={section.order}
                formatBucket={section.formatBucket}
              />
            {/if}
          </div>
        {/each}
      </div>
    {/if}

    <p class="text-muted-foreground mt-6 max-w-2xl text-xs leading-relaxed">
      {m.stats_search_no_ai_clicks()}
    </p>
  {/if}
</section>

<section class="border-foreground/12 mt-8 border-t pt-8">
  <h3 class="text-foreground text-xl font-semibold tracking-tight">
    {m.stats_breakdowns_heading()}
  </h3>
  <p class="text-muted-foreground mt-2 max-w-2xl text-sm leading-relaxed">
    {m.stats_breakdowns_description()}
  </p>
  {#if noBreakdowns !== null}
    <StatsEmptyNotice title={noBreakdowns.title} body={noBreakdowns.body} icon={UsersRound} />
  {:else}
    <div class="mt-6 grid gap-x-12 gap-y-10 lg:grid-cols-2">
      {#each breakdownSections as section (section.label)}
        <!-- Heading and description outside the branch: every section is named the same way, and
             a section that renders differently is still a section a reader can navigate to. -->
        <div>
          <h4 class="text-foreground text-base font-medium">{section.label}</h4>
          <p class="text-muted-foreground mt-1 text-xs">{section.description}</p>
          {#if section.distribution.rows.length === 0}
            <p class="text-muted-foreground mt-4 text-sm">{m.stats_breakdown_section_withheld()}</p>
          {:else if section.view === "countries"}
            <CountryBreakdown rows={section.distribution.rows} total={section.distribution.total} />
          {:else}
            <AnalyticsDistribution
              rows={section.distribution.rows}
              total={section.distribution.total}
              order={section.order}
            />
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</section>

<StatsTrustFooter />
