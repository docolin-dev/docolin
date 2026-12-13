<script lang="ts">
  import { m } from "$paraglide/messages";
  import { localizeHref } from "$paraglide/runtime";
  import PangoScoreRail from "./PangoScoreRail.svelte";
  import BarChart3 from "@lucide/svelte/icons/chart-no-axes-combined";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import StatsPath from "./StatsPath.svelte";
  let {
    active,
    id,
    statsHref,
    live,
    onStampIt,
  }: {
    active: boolean;
    id: string;
    statsHref: string;
    live: { score: number | null; verifiedCount: number; lastConfirmedAt: string | null };
    onStampIt: () => void;
  } = $props();
</script>

{#if active}
  <StatsPath {id} href={statsHref}>
    <a
      href={localizeHref(statsHref)}
      class="text-muted-foreground hover:text-foreground flex min-h-11 w-full items-center justify-between gap-3 py-2.5 text-sm transition-colors"
    >
      <span class="flex min-w-0 items-center gap-2">
        <BarChart3 class="size-4 shrink-0" aria-hidden="true" />
        <span class="truncate">{m.doco_stats_label()}</span>
      </span>
      <ChevronRight class="size-4 shrink-0" aria-hidden="true" />
    </a>
  </StatsPath>
{/if}
<PangoScoreRail
  score={live.score}
  verifiedCount={live.verifiedCount}
  lastConfirmedAt={live.lastConfirmedAt}
  {onStampIt}
/>
