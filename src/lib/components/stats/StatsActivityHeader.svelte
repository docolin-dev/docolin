<script lang="ts">
  import { m } from "$paraglide/messages";
  import { STATS_RANGE_DAYS, type StatsRangeDays } from "$lib/stats/activity";

  import StatsAllTime from "./StatsAllTime.svelte";
  import type { PublicSubjectStats } from "$lib/stats/types";

  let {
    stats,
    rangeDays = 30,
    asOfLabel,
    onSelect,
  }: {
    stats: PublicSubjectStats;
    rangeDays?: StatsRangeDays;
    asOfLabel: string | null;
    onSelect: (days: StatsRangeDays) => void;
  } = $props();
</script>

<div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
  <div class="flex flex-wrap items-baseline gap-x-4 gap-y-1">
    <h2 id="activity-heading" class="text-foreground text-xl font-semibold tracking-tight">
      {m.stats_activity_heading()}
    </h2>
    {#if asOfLabel}<span class="text-muted-foreground text-xs tabular-nums">{asOfLabel} UTC</span
      >{/if}
  </div>
  <div
    class="flex w-full flex-wrap items-center justify-between gap-x-2 gap-y-1 @2xl:w-auto @2xl:gap-x-4"
  >
    <div
      class="border-foreground/12 inline-flex w-fit border"
      role="group"
      aria-label={m.stats_range_label()}
    >
      {#each STATS_RANGE_DAYS as days (days)}
        <button
          class="focus-visible:inset-ring-ring h-11 min-w-11 px-2 text-sm tabular-nums transition-colors focus-visible:inset-ring-2 focus-visible:outline-none sm:h-10 @sm:min-w-12 @sm:px-3 pointer-coarse:h-11 {rangeDays ===
          days
            ? 'bg-foreground text-background'
            : 'text-muted-foreground hover:text-foreground'}"
          onclick={() => {
            onSelect(days);
          }}
          aria-pressed={rangeDays === days}>{days}{m.stats_range_days_suffix()}</button
        >
      {/each}
    </div>
    <StatsAllTime {stats} />
  </div>
</div>
