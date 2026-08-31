<script lang="ts">
  import { m } from "$paraglide/messages";
  import { PUBLIC_STATS_METRICS } from "$lib/analytics/subject-stats";
  import StatsActivityHeader from "./StatsActivityHeader.svelte";
  import { STATS_TILE_GRID_CLASS, statsTileClass } from "./stats-geometry";
</script>

<!-- Reserves what PublicStatsView puts above the fold, from the same header component, the same
     metric list and the same tile geometry, so nothing here can drift into a layout shift. -->
<div class="@container" role="status" aria-label={m.stats_loading()}>
  <div aria-hidden="true">
    <StatsActivityHeader />
  </div>
  <div class="mt-5">
    <div class="animate-pulse {STATS_TILE_GRID_CLASS}">
      {#each PUBLIC_STATS_METRICS as metric, index (metric)}
        <div class={statsTileClass(index, PUBLIC_STATS_METRICS.length)}>
          <div class="bg-muted h-3 w-20"></div>
          <div class="bg-muted mt-3 h-7 w-24"></div>
        </div>
      {/each}
    </div>
  </div>
</div>
