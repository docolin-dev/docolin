<script lang="ts">
  import { BarChart, LineChart } from "layerchart";
  import { getLocale } from "$paraglide/runtime";
  import { m } from "$paraglide/messages";
  import { chartBarRadiusPx, chartSeriesColor } from "$lib/chart-colors";
  import {
    chartAxisDays,
    chartBarWidth,
    chartDayFormatter,
    formatChartDay,
  } from "$lib/stats/chart-day";
  import type { ActivityPoint } from "$lib/stats/activity";
  import { CHART_PLOT_HEIGHT, chartPadding } from "./stats-geometry";
  import * as Chart from "$lib/components/ui/chart/index.js";

  let {
    data,
    label,
    emptyLabel,
    approximate,
    view,
  }: {
    data: ActivityPoint[];
    approximate: boolean;
    label: string;
    emptyLabel: string | null;
    view: "bars" | "lines";
  } = $props();

  let width = $state(0);
  let height = $state(0);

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
  const number = $derived(new Intl.NumberFormat(getLocale()));
  const axis = $derived(chartAxisDays(data.map((point) => point.day)));

  function formatDay(day: string | undefined): string {
    return formatChartDay(day, date);
  }
  function formatValue(value: unknown) {
    if (typeof value !== "number") return approximate ? m.stats_value_unavailable() : m.stats_gap();
    return (approximate ? "≈" : "") + number.format(value);
  }
  function tooltipLabel(value: unknown) {
    const point = data.find((d) => d.day === String(value));
    const status = point?.partial ? m.stats_partial() : "";
    return formatDay(String(value)) + (status ? " · " + status : "");
  }
</script>

{#snippet tooltip()}
  <Chart.Tooltip labelFormatter={tooltipLabel}>
    {#snippet formatter({ value })}
      <div class="flex w-full items-center justify-between gap-4">
        <span class="text-muted-foreground inline-flex items-center gap-2">
          <span aria-hidden="true" class="size-2" style:background-color={chartSeriesColor(0)}
          ></span>{label}
        </span>
        <span class="font-mono font-medium tabular-nums">{formatValue(value)}</span>
      </div>
    {/snippet}
  </Chart.Tooltip>
{/snippet}

<div>
  <!-- role="img" belongs on the plot, not on this box: the role hides its own children, and the
       empty state below is text a reader needs. -->
  <div
    class="w-full min-w-0 {CHART_PLOT_HEIGHT}"
    bind:clientWidth={width}
    bind:clientHeight={height}
  >
    {#if emptyLabel !== null}
      <div
        class="text-muted-foreground flex h-full items-center justify-center text-center text-sm"
      >
        {emptyLabel}
      </div>
    {:else if width > 0 && height > 0}
      <Chart.Container {config} class="h-full w-full" role="img" aria-label={label}>
        {#if view === "bars"}
          <BarChart
            {width}
            {height}
            {data}
            x="day"
            y="value"
            axis="y"
            padding={chartPadding(width)}
            series={barSeries}
            bandPadding={0.25}
            tooltipContext={{ mode: "band" }}
            {tooltip}
          />
        {:else}
          <LineChart
            {width}
            {height}
            {data}
            x="day"
            y="value"
            axis="y"
            padding={chartPadding(width)}
            series={lineSeries}
            tooltipContext={{ mode: "band" }}
            {tooltip}
          />
        {/if}
      </Chart.Container>
    {/if}
  </div>
  <div class="text-muted-foreground flex justify-between px-1 pt-2 text-xs tabular-nums">
    <span>{formatDay(axis.first)}</span>
    <span>{formatDay(axis.middle)}</span>
    <span>{formatDay(axis.last)}</span>
  </div>

  <!-- The chart is role="img", so its label is all a screen reader would otherwise get. This is
       the same series as numbers, and it is where a withheld day says so rather than reading as
       a zero. -->
  <!-- A table can outgrow a 1px height. Clip its wrapper so long series cannot extend the page. -->
  <div class="sr-only">
    <table>
      <caption>{label}</caption>
      <thead>
        <tr>
          <th scope="col">{m.stats_chart_table_date()}</th>
          <th scope="col">{label}</th>
        </tr>
      </thead>
      <tbody>
        {#each data as point (point.day)}
          <tr>
            <th scope="row">{formatDay(point.day)}</th>
            <td>
              {point.value === null
                ? point.withheld
                  ? m.stats_value_unavailable()
                  : m.stats_gap()
                : point.partial && !approximate
                  ? m.stats_minimum({ n: number.format(point.value) })
                  : formatValue(point.value) + (point.partial ? " · " + m.stats_partial() : "")}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</div>
