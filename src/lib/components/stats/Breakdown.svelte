<script lang="ts">
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import { statsDate } from "$lib/stats/chart-day";
  import { categories } from "$lib/stats/quantize";
  import type { BreakdownKey, QuantizedBreakdown } from "$lib/stats/types";
  import AnalyticsDistribution from "./AnalyticsDistribution.svelte";
  let {
    metric,
    label,
    b,
    bucketName,
  }: {
    metric: BreakdownKey;
    label: string;
    b: QuantizedBreakdown;
    bucketName: (m: BreakdownKey, k: string) => string;
  } = $props();
</script>

<div class="min-w-0">
  <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
    <h3 class="text-foreground text-base font-medium">{label}</h3>
    <time datetime={b.asOfDay} class="text-muted-foreground text-xs tabular-nums"
      >{m.stats_updated({ day: statsDate(b.asOfDay, getLocale()) })}</time
    >
  </div>
  <AnalyticsDistribution
    class="mt-4"
    rows={[
      ...b.buckets.map((row) => ({ bucket: row.key, n: row.count })),
      ...(b.other !== null ? [{ bucket: "__other", n: b.other }] : []),
    ]}
    order={metric === "read_time" || metric === "scroll_depth" || metric === "search_click.rank"
      ? categories[metric]
      : []}
    formatBucket={(key: string) => bucketName(metric, key)}
  />
</div>
