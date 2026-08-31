<script lang="ts">
  import { m } from "$paraglide/messages";
  import { STATS_RANGE_DAYS, type StatsRangeDays } from "$lib/analytics/subject-stats";

  // Shared by the loaded view and the loading skeleton, so the heading and the range control
  // reserve the same space in both.
  let {
    rangeDays = 30,
    asOfLabel,
    onSelect,
  }: {
    rangeDays?: StatsRangeDays;
    /**
     * The last day every figure is complete through, already formatted. Undefined while the
     * figures are still loading, and null once they have arrived and no day has been rolled yet:
     * the zeros below are then uncounted rather than measured, and the sentence must not claim
     * otherwise.
     */
    asOfLabel?: string | null;
    /** Omitted by the skeleton, which shows the control's shape without offering it. */
    onSelect?: (days: StatsRangeDays) => void;
  } = $props();
</script>

<div class="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
  <div>
    <h3 id="activity-heading" class="text-foreground text-xl font-semibold tracking-tight">
      {m.stats_activity_heading()}
    </h3>
    <!-- The as-of day rides in this sentence rather than a second paragraph: it qualifies the
         figures below exactly as the description does, and the skeleton reserves its width so
         the line cannot grow when the day arrives. -->
    <p class="text-muted-foreground mt-2 text-sm">
      {m.stats_activity_description()}
      {#if asOfLabel === undefined}
        <span class="bg-muted inline-block h-3 w-40 max-w-full animate-pulse align-middle"></span>
      {:else if asOfLabel === null}
        {m.stats_data_none_yet()}
      {:else}
        {m.stats_data_through({ day: asOfLabel })}
      {/if}
    </p>
  </div>
  <div
    class="border-foreground/12 inline-flex w-fit border"
    role="group"
    aria-label={m.stats_range_label()}
  >
    {#each STATS_RANGE_DAYS as days (days)}
      <button
        class="focus-visible:inset-ring-ring h-11 min-w-12 px-3 text-sm tabular-nums transition-colors focus-visible:inset-ring-2 focus-visible:outline-none disabled:cursor-default sm:h-9 {rangeDays ===
        days
          ? 'bg-foreground text-background'
          : 'text-muted-foreground hover:text-foreground'}"
        disabled={onSelect === undefined}
        onclick={() => onSelect?.(days)}
        aria-pressed={rangeDays === days}>{days}{m.stats_range_days_suffix()}</button
      >
    {/each}
  </div>
</div>
