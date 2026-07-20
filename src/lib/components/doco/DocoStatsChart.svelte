<script lang="ts">
  import { LineChart } from "layerchart";
  import { untrack } from "svelte";
  import { getLocale } from "$paraglide/runtime";
  import { isoDay } from "$lib/analytics/partition-util";
  import { prunedVersionIds } from "$lib/analytics/version-selection";
  import { CHART_SERIES_BASE_COUNT, chartSeriesColor, versionColorMap } from "$lib/chart-colors";
  import { chartAxisDays, chartDayFormatter, formatChartDay } from "$lib/analytics/chart-day";
  import VersionCompareSelect from "$lib/components/analytics/VersionCompareSelect.svelte";
  import * as Chart from "$lib/components/ui/chart/index.js";
  import DocoStatsTooltip from "./DocoStatsTooltip.svelte";

  interface HistoryPoint {
    versionId: string;
    versionNumber: number;
    versionTag: string | null;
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
    history,
    versions,
    asOfDay,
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
  }: {
    history: HistoryPoint[];
    versions: VersionPoint[];
    asOfDay: string;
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
  } = $props();

  type RangeDays = 7 | 30 | 90;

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
  const firstDay = $derived(sortedVersions.at(0)?.publishedDay ?? asOfDay);
  const dayDomain = $derived(eachDay(firstDay, asOfDay).slice(-rangeDays));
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
      days.push(isoDay(new Date(time)));
    }
    return days;
  }

  function versionLabel(version: VersionPoint): string {
    return version.versionTag ?? versionFallback(version.versionNumber);
  }

  function historyFor(version: VersionPoint): HistoryPoint[] {
    return history
      .filter((point) => point.versionId === version.versionId)
      .sort((a, b) => a.day.localeCompare(b.day));
  }

  function scoreOn(version: VersionPoint, day: string): number | null {
    if (day.localeCompare(version.publishedDay) < 0) return null;
    const recorded = historyFor(version).filter((point) => point.day.localeCompare(day) <= 0);
    const latest = recorded.at(-1);
    if (latest !== undefined) return latest.score;
    if (historyFor(version).length === 0 && version.score !== null) return version.score;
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

<div class="mt-1">
  <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
    <VersionCompareSelect
      versions={compareVersions}
      bind:selected={selectedVersionIds}
      label={filterLabel}
      allLabel={allVersionsLabel}
      noneLabel={noneVersionsLabel}
      countLabel={compareCountLabel}
    />
    <div class="border-foreground/12 inline-flex w-fit border" aria-label={rangeLabel}>
      {#each [7, 30, 90] as days (days)}
        <button
          type="button"
          class="focus-visible:inset-ring-ring h-9 min-w-12 px-3 text-sm tabular-nums transition-colors focus-visible:inset-ring-2 focus-visible:outline-none {rangeDays ===
          days
            ? 'bg-foreground text-background'
            : 'text-muted-foreground hover:text-foreground'}"
          aria-pressed={rangeDays === days}
          onclick={() => (rangeDays = days as RangeDays)}>{days}{rangeDaysSuffix}</button
        >
      {/each}
    </div>
  </div>

  <ul class="mb-3 flex min-h-5 flex-wrap gap-x-4 gap-y-2" aria-label={filterLabel}>
    {#each visibleVersions as version (version.versionId)}
      <li class="text-muted-foreground inline-flex items-center gap-2 text-xs">
        <span
          class="size-2 rounded-full"
          style:background-color={colorFor(version.versionId)}
          aria-hidden="true"
        ></span>
        <span>{versionLabel(version)}</span>
        <span class="text-foreground font-medium tabular-nums">
          {version.score === null ? unverifiedLabel : number.format(version.score)}
        </span>
      </li>
    {/each}
  </ul>

  <div
    class="h-64 w-full min-w-0 sm:h-72"
    bind:clientWidth={width}
    bind:clientHeight={height}
    role="img"
    aria-label={chartLabel}
  >
    {#if visibleVersions.length === 0}
      <div class="text-muted-foreground flex h-full items-center justify-center text-sm">
        {noneSelectedLabel}
      </div>
    {:else if width > 0 && height > 0}
      <Chart.Container {config} class="h-full w-full">
        <LineChart
          {width}
          {height}
          x="day"
          xDomain={dayDomain}
          y="value"
          yDomain={[0, MAX_SCORE]}
          axis="y"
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
    <span>{formatDay(axis.first ?? asOfDay)}</span>
    <span>{formatDay(axis.middle ?? asOfDay)}</span>
    <span>{formatDay(axis.last ?? asOfDay)}</span>
  </div>
</div>
