<script lang="ts">
  import { BarChart, LineChart } from "layerchart";
  import { getLocale } from "$paraglide/runtime";
  import { hasVersionActivity, type PublicSubjectStats } from "$lib/analytics/subject-stats";
  import { chartBarRadiusPx, chartSeriesColor, versionColorMap } from "$lib/chart-colors";
  import {
    chartAxisDays,
    chartBarWidth,
    chartDayFormatter,
    formatChartDay,
  } from "$lib/analytics/chart-day";
  import * as Chart from "$lib/components/ui/chart/index.js";
  import PublicVersionActivityTooltip from "./PublicVersionActivityTooltip.svelte";
  import { CHART_PLOT_HEIGHT } from "./stats-geometry";

  interface VersionOption {
    versionId: string;
    label: string;
  }

  interface ChartVersion extends VersionOption {
    sourceIds: string[];
    color: string;
  }

  type ChartPoint = Record<string, string | number | boolean | null> & {
    day: string;
    available: boolean;
  };

  interface SeriesPoint {
    day: string;
    value: number | null;
    available: boolean;
  }

  const MAX_NAMED_VERSIONS = 7;

  let {
    data,
    versions,
    selectedIds,
    chartLabel,
    view,
    showTotal,
    totalLabel,
    dateLabel,
    unavailableLabel,
    emptyLabel,
    noneSelectedLabel,
    note,
    laterVersionsLabel,
  }: {
    data: PublicSubjectStats["dailyVersions"]["pageRequests"];
    versions: VersionOption[];
    /** The version ids the reader chose to compare. Colors stay tied to each version. */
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
  } = $props();

  let width = $state(0);
  let height = $state(0);

  const date = $derived(chartDayFormatter(getLocale()));
  // Color follows the version, not its position in the filtered set, so deselecting
  // versions never repaints the survivors.
  const versionColor = $derived(versionColorMap(versions.map((version) => version.versionId)));
  const activeVersions = $derived(
    versions.filter((version) => selectedIds.includes(version.versionId)),
  );
  const chartVersions = $derived.by((): ChartVersion[] => {
    const colorOf = (versionId: string) => versionColor.get(versionId) ?? chartSeriesColor(0);
    const named = activeVersions.slice(0, MAX_NAMED_VERSIONS).map((version) => ({
      ...version,
      sourceIds: [version.versionId],
      color: colorOf(version.versionId),
    }));
    if (activeVersions.length <= MAX_NAMED_VERSIONS + 1) {
      return activeVersions.map((version) => ({
        ...version,
        sourceIds: [version.versionId],
        color: colorOf(version.versionId),
      }));
    }
    return [
      ...named,
      {
        versionId: "later-versions",
        label: laterVersionsLabel,
        sourceIds: activeVersions.slice(MAX_NAMED_VERSIONS).map((version) => version.versionId),
        color: chartSeriesColor(MAX_NAMED_VERSIONS),
      },
    ];
  });
  const seriesKeys = $derived(chartVersions.map((_, index) => `version${String(index)}`));
  const config = $derived(
    Object.fromEntries(
      chartVersions.map((version, index) => [
        seriesKeys[index],
        { label: version.label, color: version.color },
      ]),
    ) as Chart.ChartConfig,
  );
  function buildChartData(unavailableValue: 0 | null): ChartPoint[] {
    return data.map((point): ChartPoint => {
      const counts = new Map(
        point.versions?.map((version) => [version.versionId, version.n] as const) ?? [],
      );
      const row: ChartPoint = {
        day: point.day,
        available: point.versions !== null,
      };
      for (const [index, version] of chartVersions.entries()) {
        row[seriesKeys[index]] =
          point.versions === null
            ? unavailableValue
            : version.sourceIds.reduce((sum, versionId) => sum + (counts.get(versionId) ?? 0), 0);
      }
      return row;
    });
  }

  function barPoints(points: ChartPoint[], key: string): SeriesPoint[] {
    const series: SeriesPoint[] = [];
    for (const point of points) {
      const value = point[key];
      if (point.available && typeof value === "number" && value > 0) {
        series.push({ day: point.day, value, available: true });
      }
    }
    return series;
  }

  function linePoints(points: ChartPoint[], key: string): SeriesPoint[] {
    const series = points.map((point): SeriesPoint => {
      const value = point[key];
      return {
        day: point.day,
        value: point.available && typeof value === "number" && value > 0 ? value : null,
        available: point.available,
      };
    });
    const first = series.findIndex((point) => point.value !== null);
    if (first === -1) return [];
    let last = series.length - 1;
    while (last > first && series[last].value === null) last -= 1;
    return series.slice(first, last + 1);
  }

  let barData = $state<ChartPoint[]>(buildChartData(0));
  let lineData = $state<ChartPoint[]>(buildChartData(null));

  // Both chart trees stay mounted because LayerChart does expensive cleanup when a tree is
  // destroyed. Only refresh the visible tree, so a range change does not recompute a second,
  // invisible chart with hundreds of marks.
  $effect(() => {
    if (view === "bars") {
      barData = buildChartData(0);
    } else {
      lineData = buildChartData(null);
    }
  });

  // The table is the non-visual equivalent of whichever chart is showing, so it cannot read the
  // half-refreshed state above: in the line view `barData` still holds the previous range. It
  // takes no part in the bar/line split either, because it renders an unavailable day as a
  // spanning label rather than as a plotted 0 or a gap.
  const tableRows = $derived(buildChartData(0));

  const barDomain = $derived(barData.map((point) => point.day));
  const lineDomain = $derived(lineData.map((point) => point.day));
  // Asked of the days as this chart sees them, not of every version in the payload: versions no
  // longer drawn would otherwise keep `hasData` true and render an empty frame with axes where
  // the empty state belongs.
  const selectedDays = $derived(
    data.map((point) => ({
      day: point.day,
      versions:
        point.versions?.filter((version) =>
          chartVersions.some((chart) => chart.sourceIds.includes(version.versionId)),
        ) ?? null,
    })),
  );
  const hasData = $derived(hasVersionActivity(selectedDays));
  const barWidth = $derived(chartBarWidth(width, data.length));
  const barSeries = $derived(
    chartVersions.map((version, index) => ({
      key: seriesKeys[index],
      label: version.label,
      value: "value",
      data: barPoints(barData, seriesKeys[index]),
      color: `var(--color-${seriesKeys[index]})`,
      props: {
        width: barWidth,
        radius: chartBarRadiusPx(),
        stroke: "var(--background)",
        strokeWidth: 2,
        key: (point: SeriesPoint) => point.day,
      },
    })),
  );
  const lineSeries = $derived(
    chartVersions.map((version, index) => ({
      key: seriesKeys[index],
      label: version.label,
      value: "value",
      data: linePoints(lineData, seriesKeys[index]),
      color: `var(--color-${seriesKeys[index]})`,
      props: {
        "stroke-width": 2,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      } as const,
    })),
  );
  const axis = $derived(chartAxisDays(data.map((point) => point.day)));

  function formatDay(day: string | undefined): string {
    return formatChartDay(day, date);
  }
</script>

<!-- min-w-0 all the way down: the chart is measured with bind:clientWidth and that pixel value is
     handed to the SVG, so the rendered width becomes the element's min-content. A grid or flex
     parent defaults to min-width:auto and then cannot shrink below it, which latches the whole
     column wider than the screen and pushes the legend off the right edge. -->
<div class="min-w-0">
  <ul class="mb-3 flex min-h-5 flex-wrap gap-x-4 gap-y-2" aria-label={chartLabel}>
    {#each chartVersions as version (version.versionId)}
      <li class="text-muted-foreground flex items-center gap-2 text-xs">
        {#if view === "bars"}
          <span class="size-2.5 shrink-0" style:background-color={version.color} aria-hidden="true"
          ></span>
        {:else}
          <span
            class="w-4 shrink-0 border-t-2"
            style:border-top-color={version.color}
            aria-hidden="true"
          ></span>
        {/if}
        <span>{version.label}</span>
      </li>
    {/each}
  </ul>

  <!-- role="img" goes on the plot, not on this box: the role hides its own children, and the two
       states below it are text a reader needs. -->
  <div
    class="w-full min-w-0 {CHART_PLOT_HEIGHT}"
    bind:clientWidth={width}
    bind:clientHeight={height}
  >
    {#if chartVersions.length === 0}
      <div class="text-muted-foreground flex h-full items-center justify-center text-sm">
        {noneSelectedLabel}
      </div>
    {:else if !hasData}
      <div class="text-muted-foreground flex h-full items-center justify-center text-sm">
        {emptyLabel}
      </div>
    {:else if width > 0 && height > 0}
      <div class="grid h-full w-full min-w-0" role="img" aria-label={chartLabel}>
        <div
          class="col-start-1 row-start-1 h-full w-full {view === 'bars'
            ? ''
            : 'pointer-events-none invisible'}"
          aria-hidden={view !== "bars"}
        >
          <Chart.Container {config} class="h-full w-full">
            <BarChart
              {width}
              {height}
              x="day"
              xDomain={barDomain}
              y="value"
              axis="y"
              seriesLayout="stack"
              series={barSeries}
              bandPadding={0.25}
              tooltipContext={{ mode: "band" }}
            >
              {#snippet tooltip()}
                <PublicVersionActivityTooltip
                  {seriesKeys}
                  view="bars"
                  {totalLabel}
                  {showTotal}
                  {unavailableLabel}
                  {formatDay}
                />
              {/snippet}
            </BarChart>
          </Chart.Container>
        </div>
        <div
          class="col-start-1 row-start-1 h-full w-full {view === 'lines'
            ? ''
            : 'pointer-events-none invisible'}"
          aria-hidden={view !== "lines"}
        >
          <Chart.Container {config} class="h-full w-full">
            <LineChart
              {width}
              {height}
              x="day"
              xDomain={lineDomain}
              y="value"
              axis="y"
              series={lineSeries}
              tooltipContext={{ mode: "band" }}
            >
              {#snippet tooltip()}
                <PublicVersionActivityTooltip
                  {seriesKeys}
                  view="lines"
                  {totalLabel}
                  {showTotal}
                  {unavailableLabel}
                  {formatDay}
                />
              {/snippet}
            </LineChart>
          </Chart.Container>
        </div>
      </div>
    {/if}
  </div>

  <div class="text-muted-foreground flex justify-between px-1 pt-2 text-xs tabular-nums">
    <span>{formatDay(axis.first)}</span>
    <span>{formatDay(axis.middle)}</span>
    <span>{formatDay(axis.last)}</span>
  </div>
  <p class="text-muted-foreground mt-3 text-xs leading-relaxed">{note}</p>

  <!-- Emitted only when the chart has something to describe, matching the plot beside it. With no
       version selected there are no columns, and the unavailable-day cell would span none. -->
  {#if hasData && chartVersions.length > 0}
    <table class="sr-only">
      <caption>{chartLabel}</caption>
      <thead>
        <tr>
          <th scope="col">{dateLabel}</th>
          {#each chartVersions as version (version.versionId)}
            <th scope="col">{version.label}</th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#each tableRows as point (point.day)}
          <tr>
            <th scope="row">{formatDay(point.day)}</th>
            {#if point.available}
              {#each seriesKeys as key (key)}
                <td>{point[key]}</td>
              {/each}
            {:else}
              <td colspan={chartVersions.length}>{unavailableLabel}</td>
            {/if}
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}
</div>
