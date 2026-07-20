<script lang="ts">
  import { BarChart, LineChart } from "layerchart";
  import { getLocale } from "$paraglide/runtime";
  import { chartBarRadiusPx, chartSeriesColor } from "$lib/chart-colors";
  import {
    chartAxisDays,
    chartBarWidth,
    chartDayFormatter,
    formatChartDay,
  } from "$lib/analytics/chart-day";
  import * as Chart from "$lib/components/ui/chart/index.js";

  let {
    data,
    label,
    emptyLabel,
    view,
  }: {
    data: { day: string; value: number | null }[];
    label: string;
    emptyLabel: string;
    view: "bars" | "lines";
  } = $props();

  let width = $state(0);
  let height = $state(0);
  let barData = $state(data);
  let lineData = $state(data);

  // Keep both views mounted for fast view switching, but do not make the invisible chart
  // recompute every mark when the metric or time range changes.
  $effect(() => {
    if (view === "bars") {
      barData = data;
    } else {
      lineData = data;
    }
  });

  const hasData = $derived(data.some((point) => point.value !== null));
  const config = $derived({ value: { label, color: chartSeriesColor(0) } } as Chart.ChartConfig);
  const barWidth = $derived(chartBarWidth(width, data.length));
  const barSeries = $derived([
    {
      key: "value",
      label,
      color: "var(--color-value)",
      value: "value",
      props: { width: barWidth, radius: chartBarRadiusPx(), strokeWidth: 0 },
    },
  ]);
  const lineSeries = $derived([
    {
      key: "value",
      label,
      color: "var(--color-value)",
      value: "value",
      props: {
        "stroke-width": 2,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      } as const,
    },
  ]);
  const date = $derived(chartDayFormatter(getLocale()));
  const axis = $derived(chartAxisDays(data.map((point) => point.day)));

  function formatDay(day: string | undefined): string {
    return formatChartDay(day, date);
  }
</script>

<div>
  <div
    class="h-64 w-full min-w-0 sm:h-72"
    bind:clientWidth={width}
    bind:clientHeight={height}
    role="img"
    aria-label={label}
  >
    {#if !hasData}
      <div class="text-muted-foreground flex h-full items-center justify-center text-sm">
        {emptyLabel}
      </div>
    {:else if width > 0 && height > 0}
      <div class="grid h-full w-full min-w-0">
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
              data={barData}
              x="day"
              y="value"
              axis="y"
              series={barSeries}
              bandPadding={0.25}
              tooltipContext={{ mode: "band" }}
            >
              {#snippet tooltip()}
                <Chart.Tooltip labelFormatter={(value) => formatDay(String(value))} />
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
              data={lineData}
              x="day"
              y="value"
              axis="y"
              series={lineSeries}
              tooltipContext={{ mode: "band" }}
            >
              {#snippet tooltip()}
                <Chart.Tooltip labelFormatter={(value) => formatDay(String(value))} />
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
</div>
