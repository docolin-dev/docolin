<script lang="ts">
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  import StatsFigure from "./StatsFigure.svelte";
  import Breakdown from "./Breakdown.svelte";
  import { statsDate } from "$lib/stats/chart-day";
  import Activity from "./Activity.svelte";
  import AnalyticsDistribution from "./AnalyticsDistribution.svelte";
  import StatsEmptyNotice from "./StatsEmptyNotice.svelte";
  import UsersRound from "@lucide/svelte/icons/users-round";
  import { metrics } from "$lib/stats/quantize";
  import { partial } from "$lib/stats/degradation";
  import { actions } from "$lib/stats/dimensions";
  import type { PublicSubjectStats, BreakdownKey } from "$lib/stats/types";
  let { stats }: { stats: PublicSubjectStats } = $props();
  const totals = $derived(stats.totals);
  const since = $derived(
    stats.collectionStartDay
      ? m.stats_since({ day: statsDate(stats.collectionStartDay, getLocale()) })
      : null,
  );
  const searches = $derived([
    [m.stats_runs(), totals.searches],
    [m.stats_zeros(), totals.searchZeros],
    [m.stats_impressions(), totals.searchImpressions],
    [m.stats_clicks(), totals.searchClicks],
  ] as const);
  const labels = $derived({
    scroll_depth: m.stats_scroll(),
    read_time: m.stats_time(),
    referrer_category: m.stats_ref(),
    "search_run.surface": m.stats_surface(),
    "search_run.kind": m.stats_kind(),
    "search_zero.kind": m.stats_zero_kind(),
    "search_click.rank": m.stats_rank(),
    "mcp_tool_call.tool": m.stats_tools(),
    "mcp_connect.client": m.stats_clients(),
  } satisfies Record<BreakdownKey, string>);
  const names = $derived<Record<string, string>>({
    claude: "Claude",
    cursor: "Cursor",
    chatgpt: "ChatGPT",
    codex: "Codex",
    vscode: "VS Code",
    windsurf: "Windsurf",
    zed: "Zed",
    direct: m.stats_direct(),
    search: m.stats_search_label(),
    social: m.stats_social(),
    ai_assistant: m.stats_ai_assistant(),
    code_host: m.stats_code_host(),
    other_site: m.stats_other_site(),
    other: m.stats_other(),
    palette: m.stats_palette(),
    hero: m.stats_hero(),
  });
  const published = $derived(
    stats.breakdowns.status === "published" ? stats.breakdowns.metrics : {},
  );
  const groups = $derived(
    metrics.flatMap((metric) => {
      const b = published[metric];
      return b ? [{ metric, label: labels[metric], b }] : [];
    }),
  );
  const searchMetrics = $derived(groups.filter(({ metric }) => metric.startsWith("search_")));
  const engagementMetrics = $derived(groups.filter(({ metric }) => !metric.startsWith("search_")));
  const countsSearchRuns = $derived(stats.scope === "site");
  const searchPartial = $derived(partial(totals.degradedClasses, "search"));
  function bucketName(metric: BreakdownKey, key: string) {
    if (key === "__other") return m.stats_other_grouped();
    if (metric === "mcp_tool_call.tool") return key;
    if (metric === "scroll_depth") return key + "%";
    return names[key] ?? key;
  }
</script>

<div class="@container">
  {#if !stats.settledDaysTotal}
    <StatsEmptyNotice
      class="mt-5"
      title={m.stats_empty()}
      body={stats.collectionStartDay ? m.stats_empty_hint() : m.stats_not_started()}
      icon={UsersRound}
    />
  {:else}
    <Activity {stats} />
    <section
      class="border-foreground/12 mt-8 border-t pt-8 {searchMetrics.length === 1
        ? 'grid gap-x-12 gap-y-8 @3xl:grid-cols-2'
        : ''}"
    >
      <div>
        <div class="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h2 class="text-xl font-semibold tracking-tight">
            {countsSearchRuns ? m.stats_search_heading() : m.stats_search_found_heading()}
          </h2>
          {#if since}<span class="text-muted-foreground text-xs tabular-nums">{since}</span>{/if}
        </div>
        <dl
          class="mt-5 grid grid-cols-2 gap-x-5 gap-y-0 @3xl:gap-x-12 {countsSearchRuns &&
          searchMetrics.length !== 1
            ? '@3xl:grid-cols-4'
            : ''}"
        >
          {#each searches as [label, n] (label)}
            {#if n !== undefined}<StatsFigure
                class="@max-3xl:[&:nth-child(n+3)]:mt-5"
                {label}
                {n}
                low={searchPartial}
              />{/if}
          {/each}
        </dl>
      </div>
      {#if searchMetrics.length}
        <div
          class={searchMetrics.length === 1
            ? "min-w-0"
            : "mt-8 grid gap-x-12 gap-y-8 @3xl:grid-cols-2"}
        >
          {#each searchMetrics as group (group.metric)}
            <Breakdown {...group} {bucketName} />
          {/each}
        </div>
      {/if}
    </section>
    <section class="border-foreground/12 mt-8 border-t pt-8">
      <h2 class="text-xl font-semibold tracking-tight">{m.stats_breakdowns()}</h2>
      <div class="mt-5 grid gap-x-12 gap-y-8 @3xl:grid-cols-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h3 class="font-medium">{m.stats_actions()}</h3>
            {#if since}<span class="text-muted-foreground text-xs tabular-nums">{since}</span>{/if}
          </div>
          <AnalyticsDistribution
            class="mt-4"
            exact={!partial(totals.degradedClasses, "headlines")}
            rows={actions.map((k) => ({ bucket: m[`stats_${k}`](), n: totals.actionCounts[k] }))}
          />
        </div>
        {#each engagementMetrics as group (group.metric)}
          <Breakdown {...group} {bucketName} />
        {/each}
      </div>
      {#if stats.breakdowns.status === "unavailable"}
        <p class="text-muted-foreground mt-4 text-sm">{m.stats_unavailable()}</p>
      {:else if stats.breakdowns.status !== "published" || Object.keys(stats.breakdowns.omittedReasons).length}
        <p class="text-muted-foreground mt-4 text-sm">{m.stats_waiting()}</p>
      {/if}
    </section>
  {/if}
</div>
