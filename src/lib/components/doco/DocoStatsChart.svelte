<script lang="ts">
  import { LineChart } from "layerchart";
  import { untrack } from "svelte";
  import { getLocale } from "$paraglide/runtime";

  import { prunedVersionIds } from "$lib/stats/version-selection";
  import { CHART_SERIES_BASE_COUNT, chartSeriesColor, versionColorMap } from "$lib/chart-colors";
  import { chartAxisDays, chartDayFormatter, formatChartDay } from "$lib/stats/chart-day";
  import VersionCompareSelect from "$lib/components/stats/VersionCompareSelect.svelte";
  import { CHART_PLOT_HEIGHT, chartPadding } from "$lib/components/stats/stats-geometry";
  import * as Chart from "$lib/components/ui/chart/index.js";
  import DocoStatsTooltip from "./DocoStatsTooltip.svelte";

  interface HistoryPoint {
    versionId: string;
    day: string;
    score: number | null;
    stampCount: number;
  }

  interface VersionPoint {
    versionId: string;
    versionNumber: number;
    versionTag: string | null;
    publishedDay: string;
    score: number | null;
  }

  interface SeriesPoint {
    day: string;
    value: number | null;
  }

  const DAY_IN_MILLISECONDS = 86_400_000;
  const MAX_SCORE = 1000;

  let {
    class: className,
    history,
    missingDays,
    versions,
    todayUtc,
    versionFallback,
    unverifiedLabel,
    allVersionsLabel,
    filterLabel,
    compareCountLabel,
    noneVersionsLabel,
    noneSelectedLabel,
    rangeLabel,
    rangeDaysSuffix,
    chartLabel,
    dateLabel,
  }: {
    class?: string;
    history: HistoryPoint[];
    missingDays: string[];
    versions: VersionPoint[];
    todayUtc: string;
    versionFallback: (versionNumber: number) => string;
    unverifiedLabel: string;
    allVersionsLabel: string;
    filterLabel: string;
    compareCountLabel: (count: number) => string;
    noneVersionsLabel: string;
    noneSelectedLabel: string;
    rangeLabel: string;
    rangeDaysSuffix: string;
    chartLabel: string;
    dateLabel: string;
  } = $props();

  // Deliberately not `STATS_RANGE_DAYS`: that ladder is the analytics traffic windows, and it
  // builds the SQL those unions are computed over. This chart plots score history from a
  // different table, so sharing the constant would make adding a traffic window silently change
  // what this chart offers.
  const SCORE_RANGE_DAYS = [7, 30, 90] as const;
  type RangeDays = (typeof SCORE_RANGE_DAYS)[number];

  let width = $state(0);
  let height = $state(0);
  let rangeDays = $state<RangeDays>(90);

  const sortedVersions = $derived([...versions].sort((a, b) => a.versionNumber - b.versionNumber));
  const versionColors = $derived(
    versionColorMap(sortedVersions.map((version) => version.versionId)),
  );
  const colorFor = (versionId: string): string =>
    versionColors.get(versionId) ?? chartSeriesColor(0);
  const dashFor = (versionId: string): string | undefined => {
    const cycle = Math.floor(
      sortedVersions.findIndex((version) => version.versionId === versionId) /
        CHART_SERIES_BASE_COUNT,
    );
    if (cycle % 3 === 1) return "7 4";
    if (cycle % 3 === 2) return "2 4";
    return undefined;
  };

  let selectedVersionIds = $state<string[]>(
    untrack(() => versions.map((version) => version.versionId)),
  );

  $effect(() => {
    const kept = prunedVersionIds(selectedVersionIds, versions);
    if (kept !== null) selectedVersionIds = kept;
  });

  const date = $derived(chartDayFormatter(getLocale()));
  const number = $derived(new Intl.NumberFormat(getLocale()));
  const compareVersions = $derived(
    sortedVersions.map((version) => ({
      versionId: version.versionId,
      label: versionLabel(version),
      color: colorFor(version.versionId),
    })),
  );
  const visibleVersions = $derived(
    sortedVersions.filter((version) => selectedVersionIds.includes(version.versionId)),
  );
  const firstDay = $derived(sortedVersions.at(0)?.publishedDay ?? todayUtc);
  const dayDomain = $derived(eachDay(firstDay, todayUtc).slice(-rangeDays));
  const axis = $derived(chartAxisDays(dayDomain));

  const seriesKeys = $derived(
    visibleVersions.map((version) =>
      String(sortedVersions.findIndex((candidate) => candidate.versionId === version.versionId)),
    ),
  );
  const config = $derived(
    Object.fromEntries(
      visibleVersions.map((version, index) => [
        seriesKeys[index],
        { label: versionLabel(version), color: colorFor(version.versionId) },
      ]),
    ) as Chart.ChartConfig,
  );
  const lineSeries = $derived(
    visibleVersions.map((version, index) => ({
      key: seriesKeys[index],
      label: versionLabel(version),
      value: "value",
      data: seriesData(version),
      color: `var(--color-${seriesKeys[index]})`,
      props: {
        "stroke-width": 2,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "stroke-dasharray": dashFor(version.versionId),
      } as const,
    })),
  );

  function eachDay(start: string, end: string): string[] {
    const startTime = Date.parse(`${start}T00:00:00Z`);
    const endTime = Date.parse(`${end}T00:00:00Z`);
    if (Number.isNaN(startTime) || Number.isNaN(endTime) || startTime > endTime) return [start];
    const days: string[] = [];
    for (let time = startTime; time <= endTime; time += DAY_IN_MILLISECONDS) {
      days.push(new Date(time).toISOString().slice(0, 10));
    }
    return days;
  }

  function versionLabel(version: VersionPoint): string {
    return version.versionTag ?? versionFallback(version.versionNumber);
  }

  // Grouped and sorted once: `scoreOn` reads this per day per visible version, so deriving it
  // inside the lookup re-sorts the whole history on the order of a thousand times per toggle.
  const historyByVersion = $derived.by(() => {
    const byVersion: Record<string, HistoryPoint[]> = {};
    for (const point of history) {
      (byVersion[point.versionId] ??= []).push(point);
    }
    for (const points of Object.values(byVersion)) {
      points.sort((a, b) => a.day.localeCompare(b.day));
    }
    return byVersion;
  });

  function scoreOn(version: VersionPoint, day: string): number | null {
    if (missingDays.includes(day) || day.localeCompare(version.publishedDay) < 0) return null;
    const recorded = historyByVersion[version.versionId] ?? [];
    const latest = recorded.findLast((point) => point.day.localeCompare(day) <= 0);
    if (latest !== undefined) return latest.score;
    return null;
  }

  // The series starts at the version's first recorded score. Earlier days (pre-publish, or
  // published but not yet rated) are null, so the line has no leading run along the baseline.
  function seriesData(version: VersionPoint): SeriesPoint[] {
    const points = dayDomain.map((day) => ({ day, value: scoreOn(version, day) }));
    const first = points.findIndex((point) => point.value !== null);
    return first === -1 ? [] : points.slice(first);
  }

  function formatDay(day: string): string {
    return formatChartDay(day, date);
  }
</script>

<div class={className}>
  <div class="mb-4 flex items-center justify-between gap-2 @sm:gap-3">
    <VersionCompareSelect
      versions={compareVersions}
      bind:selected={selectedVersionIds}
      label={filterLabel}
      allLabel={allVersionsLabel}
      noneLabel={noneVersionsLabel}
      countLabel={compareCountLabel}
    />
    <div class="border-foreground/12 inline-flex w-fit border" role="group" aria-label={rangeLabel}>
      {#each SCORE_RANGE_DAYS as days (days)}
        <button
          type="button"
          class="focus-visible:inset-ring-ring h-11 min-w-11 px-2 text-sm tabular-nums transition-colors focus-visible:inset-ring-2 focus-visible:outline-none sm:h-10 @sm:min-w-12 @sm:px-3 pointer-coarse:h-11 {rangeDays ===
          days
            ? 'bg-foreground text-background'
            : 'text-muted-foreground hover:text-foreground'}"
          aria-pressed={rangeDays === days}
          onclick={() => (rangeDays = days)}>{days}{rangeDaysSuffix}</button
        >
      {/each}
    </div>
  </div>

  <ul
    class="mb-3 grid min-h-5 grid-cols-2 gap-x-4 gap-y-2 @sm:flex @sm:flex-wrap"
    aria-label={filterLabel}
  >
    {#each visibleVersions as version (version.versionId)}
      <li class="text-muted-foreground inline-flex min-w-0 items-center gap-2 text-xs">
        <span
          class="size-2 shrink-0 rounded-full"
          style:background-color={colorFor(version.versionId)}
          aria-hidden="true"
        ></span>
        <span class="wrap-anywhere">{versionLabel(version)}</span>
        <span class="text-foreground font-medium tabular-nums">
          {version.score === null ? unverifiedLabel : number.format(version.score)}
        </span>
      </li>
    {/each}
  </ul>

  <!-- role="img" goes on the plot, not on this box: the role hides its own children, and the
       none-selected state below it is text a reader needs. -->
  <div
    class="w-full min-w-0 {CHART_PLOT_HEIGHT}"
    bind:clientWidth={width}
    bind:clientHeight={height}
  >
    {#if visibleVersions.length === 0}
      <div class="text-muted-foreground flex h-full items-center justify-center text-sm">
        {noneSelectedLabel}
      </div>
    {:else if width > 0 && height > 0}
      <Chart.Container {config} class="h-full w-full" role="img" aria-label={chartLabel}>
        <LineChart
          {width}
          {height}
          x="day"
          xDomain={dayDomain}
          y="value"
          yDomain={[0, MAX_SCORE]}
          axis="y"
          padding={chartPadding(width)}
          series={lineSeries}
          tooltipContext={{ mode: "band" }}
        >
          {#snippet tooltip()}
            <DocoStatsTooltip {seriesKeys} {formatDay} emptyLabel={unverifiedLabel} />
          {/snippet}
        </LineChart>
      </Chart.Container>
    {/if}
  </div>

  <div class="text-muted-foreground flex justify-between px-1 pt-2 text-xs tabular-nums">
    <span>{formatDay(axis.first ?? todayUtc)}</span>
    <span>{formatDay(axis.middle ?? todayUtc)}</span>
    <span>{formatDay(axis.last ?? todayUtc)}</span>
  </div>

  <!-- The plot is role="img", so its label is all a screen reader would otherwise get, and the
       legend gives only each version's current score rather than its trajectory. -->
  {#if visibleVersions.length > 0}
    <!-- A table can outgrow a 1px height. Clip its wrapper so long series cannot extend the page. -->
    <div class="sr-only">
      <table>
        <caption>{chartLabel}</caption>
        <thead>
          <tr>
            <th scope="col">{dateLabel}</th>
            {#each visibleVersions as version (version.versionId)}
              <th scope="col">{versionLabel(version)}</th>
            {/each}
          </tr>
        </thead>
        <tbody>
          {#each dayDomain as day (day)}
            <tr>
              <th scope="row">{formatDay(day)}</th>
              {#each visibleVersions as version (version.versionId)}
                <td>{scoreOn(version, day) ?? unverifiedLabel}</td>
              {/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>
