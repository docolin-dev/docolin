<script lang="ts">
  import { onMount, untrack, type Component } from "svelte";
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import {
    RANK_BUCKETS,
    READ_TIME_BUCKETS,
    SCROLL_BUCKETS,
    type SearchSurface,
  } from "$lib/analytics/buckets";
  import { percentOfTotal } from "$lib/analytics/percent";
  import { ACTION_EVENTS } from "$lib/analytics/reader-actions";
  import {
    COUNTRY_BREAKDOWN_METRIC,
    type PublicStatsMetric,
    type PublicSubjectStats,
    type UniqueYear,
  } from "$lib/analytics/subject-stats";
  import { prunedVersionIds } from "$lib/analytics/version-selection";
  import { chartSeriesColor, versionColorMap } from "$lib/chart-colors";
  import AnalyticsDistribution from "./AnalyticsDistribution.svelte";
  import CountryBreakdown from "./CountryBreakdown.svelte";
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
    uniqueReaders = [],
    versions = [],
    VersionActivityChart = null,
    scope,
  }: {
    stats: PublicSubjectStats;
    uniqueReaders?: UniqueYear[];
    versions?: { versionId: string; label: string }[];
    VersionActivityChart?: VersionActivityChartComponent | null;
    scope: "site" | "project" | "doco";
  } = $props();

  type RangeDays = 7 | 30 | 90;
  // Reads, not unique readers: a daily unique count is withheld below the floor, so for most
  // docos the unique chart is empty on arrival even though the window tile above it has a
  // figure. Reads are exact every day and make the first chart a reader sees a real one.
  let selectedMetric = $state<PublicStatsMetric>("reads");
  let rangeDays = $state<RangeDays>(30);
  let chartView = $state<"bars" | "lines">("bars");
  let ActivityChart = $state<Component<{
    data: { day: string; value: number | null }[];
    label: string;
    emptyLabel: string;
    view: "bars" | "lines";
  }> | null>(null);
  let UniqueReadersYearChart = $state<Component<{
    data: UniqueYear[];
    label: string;
  }> | null>(null);

  const number = $derived(new Intl.NumberFormat(getLocale()));
  const metrics = $derived([
    { key: "uniqueReaders" as const, label: m.stats_metric_unique_readers(), approximate: true },
    { key: "reads" as const, label: m.stats_metric_reads(), approximate: false },
    { key: "pageRequests" as const, label: m.stats_metric_page_requests(), approximate: false },
    { key: "aiFetches" as const, label: m.stats_metric_ai_fetches(), approximate: false },
    { key: "actions" as const, label: m.stats_metric_actions(), approximate: false },
  ]);
  const selectedLabel = $derived(
    metrics.find((metric) => metric.key === selectedMetric)?.label ??
      m.stats_metric_unique_readers(),
  );
  const showsVersionChart = $derived(scope === "doco" && versions.length > 0);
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
      const value =
        metric.key === "uniqueReaders"
          ? (uniqueWindow?.readers ?? 0)
          : currentDays.reduce((sum, point) => sum + point[metric.key], 0);
      const previousValue =
        metric.key === "uniqueReaders"
          ? (uniqueWindow?.previousReaders ?? 0)
          : previousDays.reduce((sum, point) => sum + point[metric.key], 0);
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
  // The reader actions are stored as separate metrics and folded into one "actions" tile; this
  // splits the all-time total back out as a distribution, like the other breakdowns.
  const actionsSection = $derived({
    label: m.stats_breakdown_actions(),
    description: m.stats_breakdown_actions_description(),
    rows: ACTION_EVENTS.map((event) => ({
      bucket: actionLabels[event](),
      n: stats.totals[event] ?? 0,
    })).filter((action) => action.n > 0),
    order: [] as readonly string[],
    view: "distribution" as const,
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
  const zeroRate = $derived(percentOfTotal(stats.totals.search_zero ?? 0, searchRuns));
  // Keyed on SEARCH_SURFACES so a new surface must be labelled here, but looked up loosely:
  // the bucket is whatever the rollup stored, and an unknown one falls back to its raw name.
  const surfaceLabels: Record<SearchSurface, () => string> = {
    palette: m.stats_search_surface_palette,
    hero: m.stats_search_surface_hero,
    search: m.stats_search_surface_search,
    mcp: m.stats_search_surface_mcp,
  };
  const searchSections = $derived(
    stats.breakdowns === null
      ? []
      : [
          {
            label: countsSearchRuns ? m.stats_search_by_surface() : m.stats_search_found_by(),
            description: countsSearchRuns
              ? m.stats_search_by_surface_description()
              : scope === "project"
                ? m.stats_search_found_by_project_description()
                : m.stats_search_found_by_description(),
            rows:
              (countsSearchRuns
                ? stats.breakdowns["search_run.surface"]
                : stats.breakdowns["search_impression.surface"]) ?? [],
            order: [] as readonly string[],
            formatBucket: (bucket: string) =>
              (surfaceLabels as Partial<Record<string, () => string>>)[bucket]?.() ?? bucket,
          },
          {
            label: m.stats_search_rank(),
            description: m.stats_search_rank_description(),
            rows: stats.breakdowns["search_click.rank"] ?? [],
            order: RANK_BUCKETS as readonly string[],
            formatBucket: (bucket: string) => bucket,
          },
        ].filter((section) => section.rows.length > 0),
  );
  const breakdownSections = $derived(
    stats.breakdowns === null
      ? []
      : (scope === "site" || scope === "project"
          ? [
              {
                label: m.stats_breakdown_countries(),
                description: m.stats_breakdown_countries_description(),
                rows: stats.breakdowns[COUNTRY_BREAKDOWN_METRIC] ?? [],
                order: [] as readonly string[],
                view: "countries" as const,
              },
              {
                label: m.stats_breakdown_scroll(),
                description: m.stats_breakdown_scroll_description(),
                rows: stats.breakdowns["scroll_depth.bucket"] ?? [],
                order: SCROLL_BUCKETS,
                view: "distribution" as const,
              },
              {
                label: m.stats_breakdown_read_time(),
                description: m.stats_breakdown_read_time_description(),
                rows: stats.breakdowns["read_time.bucket"] ?? [],
                order: READ_TIME_BUCKETS,
                view: "distribution" as const,
              },
              {
                label: m.stats_breakdown_referrers(),
                description: m.stats_breakdown_referrers_description(),
                rows: stats.breakdowns["referrer.host"] ?? [],
                order: [] as readonly string[],
                view: "distribution" as const,
              },
              actionsSection,
            ]
          : [
              {
                label: m.stats_breakdown_scroll(),
                description: m.stats_breakdown_scroll_description(),
                rows: stats.breakdowns["scroll_depth.bucket"] ?? [],
                order: SCROLL_BUCKETS,
                view: "distribution" as const,
              },
              {
                label: m.stats_breakdown_read_time(),
                description: m.stats_breakdown_read_time_description(),
                rows: stats.breakdowns["read_time.bucket"] ?? [],
                order: READ_TIME_BUCKETS,
                view: "distribution" as const,
              },
              {
                label: m.stats_breakdown_tabs(),
                description: m.stats_breakdown_tabs_description(),
                rows: stats.breakdowns["tab_choice.bucket"] ?? [],
                order: [] as readonly string[],
                view: "distribution" as const,
              },
              {
                label: m.stats_breakdown_referrers(),
                description: m.stats_breakdown_referrers_description(),
                rows: stats.breakdowns["referrer.host"] ?? [],
                order: [] as readonly string[],
                view: "distribution" as const,
              },
              actionsSection,
            ]
        ).filter((section) => section.rows.length > 0),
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
  <div class="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
    <div>
      <h3 id="activity-heading" class="text-foreground text-xl font-semibold tracking-tight">
        {m.stats_activity_heading()}
      </h3>
      <p class="text-muted-foreground mt-2 text-sm">{m.stats_activity_description()}</p>
    </div>
    <div class="border-foreground/12 inline-flex w-fit border" aria-label={m.stats_range_label()}>
      {#each [7, 30, 90] as days (days)}
        <button
          class="focus-visible:inset-ring-ring h-11 min-w-12 px-3 text-sm tabular-nums transition-colors focus-visible:inset-ring-2 focus-visible:outline-none sm:h-9 {rangeDays ===
          days
            ? 'bg-foreground text-background'
            : 'text-muted-foreground hover:text-foreground'}"
          onclick={() => (rangeDays = days as RangeDays)}
          aria-pressed={rangeDays === days}>{days}{m.stats_range_days_suffix()}</button
        >
      {/each}
    </div>
  </div>

  <div class="mt-5">
    <div class="border-foreground/12 grid grid-cols-2 border @3xl:grid-cols-5">
      {#each metricTotals as metric, index (metric.key)}
        <button
          class="group/tile hover:bg-muted/40 focus-visible:ring-ring relative min-h-24 px-4 py-4 text-left transition-colors focus-visible:ring-2 focus-visible:outline-none sm:px-5 {index %
            2 ===
            0 && index < metrics.length - (metrics.length % 2)
            ? 'border-foreground/10 border-r @3xl:border-r-0'
            : ''} {index < metrics.length - (metrics.length % 2 === 0 ? 2 : 1)
            ? 'border-foreground/10 border-b @3xl:border-b-0'
            : ''} {index > 0 ? '@3xl:border-foreground/10 @3xl:border-l' : ''} {metrics.length %
            2 ===
            1 && index === metrics.length - 1
            ? 'col-span-2 @3xl:col-span-1'
            : ''} {selectedMetric === metric.key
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
              <span
                class="text-muted-foreground text-xs tabular-nums"
                aria-label={`${
                  metric.change === null
                    ? m.stats_change_new()
                    : `${metric.change > 0 ? "+" : ""}${String(Math.round(metric.change * 100))}%`
                } ${m.stats_change_previous()}`}
              >
                {#if metric.change === null}
                  {m.stats_change_new()}
                {:else}
                  {metric.change > 0 ? "+" : ""}{Math.round(metric.change * 100)}%
                {/if}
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
            triggerClass="h-9 min-w-44"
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
              <div class="bg-muted/50 h-64 w-full animate-pulse sm:h-72"></div>
              <div class="h-6"></div>
              <div class="mt-3 h-4"></div>
            </div>
          {/if}
        {:else if ActivityChart !== null}
          <ActivityChart
            data={chartData}
            label={selectedLabel}
            emptyLabel={m.stats_unique_daily_empty()}
            view={chartView}
          />
        {:else}
          <div>
            <div class="bg-muted/50 h-64 w-full animate-pulse sm:h-72"></div>
            <div class="h-6"></div>
          </div>
        {/if}
      </div>
    </div>
  </div>
</section>

{#if uniqueReaders.length > 0}
  <section class="mt-8">
    <div class="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
      <div class="max-w-xl">
        <h3 class="text-foreground text-base font-medium">{m.stats_unique_heading()}</h3>
        <p class="text-muted-foreground mt-2 text-xs leading-relaxed">
          {m.stats_unique_year_note()}
        </p>
      </div>
      {#if UniqueReadersYearChart !== null}
        <UniqueReadersYearChart data={uniqueReaders} label={m.stats_metric_unique_readers()} />
      {:else}
        <div class="bg-muted/50 h-28 w-44 animate-pulse"></div>
      {/if}
    </div>
  </section>
{/if}

{#if hasSearchData}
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
            {zeroRate}%
          </span>
        </div>
      {/if}
    </div>

    {#if searchSections.length > 0}
      <div class="mt-6 grid gap-x-12 gap-y-10 lg:grid-cols-2">
        {#each searchSections as section (section.label)}
          <div>
            <h4 class="text-foreground text-base font-medium">{section.label}</h4>
            <p class="text-muted-foreground mt-1 text-xs">{section.description}</p>
            <AnalyticsDistribution
              rows={section.rows}
              order={section.order}
              formatBucket={section.formatBucket}
            />
          </div>
        {/each}
      </div>
    {/if}

    <p class="text-muted-foreground mt-6 max-w-2xl text-xs leading-relaxed">
      {m.stats_search_no_ai_clicks()}
    </p>
  </section>
{/if}

<section class="mt-8 {uniqueReaders.length > 0 ? 'border-foreground/12 border-t pt-8' : ''}">
  <h3 class="text-foreground text-xl font-semibold tracking-tight">
    {m.stats_breakdowns_heading()}
  </h3>
  <p class="text-muted-foreground mt-2 max-w-2xl text-sm leading-relaxed">
    {m.stats_breakdowns_description()}
  </p>
  {#if stats.breakdowns === null}
    <div class="border-foreground/12 mt-5 border-y py-6">
      <p class="text-muted-foreground max-w-2xl text-sm leading-relaxed">
        {m.stats_breakdowns_private({ count: stats.breakdownThreshold })}
      </p>
    </div>
  {:else if breakdownSections.length === 0}
    <p class="text-muted-foreground mt-5 text-sm">{m.stats_breakdowns_empty()}</p>
  {:else}
    <div class="mt-6 grid gap-x-12 gap-y-10 lg:grid-cols-2">
      {#each breakdownSections as section (section.label)}
        <div>
          {#if section.view === "countries"}
            <CountryBreakdown rows={section.rows} />
          {:else}
            <h4 class="text-foreground text-base font-medium">{section.label}</h4>
            <p class="text-muted-foreground mt-1 text-xs">{section.description}</p>
            <AnalyticsDistribution rows={section.rows} order={section.order} />
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</section>

<StatsTrustFooter />
