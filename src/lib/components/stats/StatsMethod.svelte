<script lang="ts">
  import { m } from "$paraglide/messages";
  import * as Popover from "$lib/components/ui/popover";
  import Info from "@lucide/svelte/icons/info";
</script>

<Popover.Root>
  <Popover.Trigger
    class="text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none"
  >
    <Info aria-hidden="true" class="size-5 sm:size-4" /><span class="sr-only sm:not-sr-only"
      >{m.stats_method()}</span
    >
  </Popover.Trigger>
  <Popover.Content
    align="end"
    collisionPadding={16}
    aria-label={m.stats_method()}
    class="max-h-[min(75dvh,32rem)] w-96 max-w-[calc(100vw-2rem)] gap-4 overflow-y-auto p-5 text-sm leading-relaxed"
  >
    <dl class="grid gap-4">
      {#each [[m.stats_reads(), m.stats_read_hint()], [m.stats_metric_unique_readers(), m.stats_reach_hint()], [m.stats_ai(), m.stats_ai_hint()], [m.stats_breakdowns(), m.stats_ranges()], [m.stats_coverage(), m.stats_coverage_hint()]] as [term, definition] (term)}
        <div>
          <dt class="font-medium">{term}</dt>
          <dd class="text-muted-foreground">{definition}</dd>
        </div>
      {/each}
    </dl>
    <p class="border-foreground/12 border-t pt-4">{m.stats_honesty_body()}</p>
  </Popover.Content>
</Popover.Root>
