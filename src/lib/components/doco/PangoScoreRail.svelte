<script lang="ts">
  import { m } from "$paraglide/messages";
  import PawPrint from "@lucide/svelte/icons/paw-print";

  let { score }: { score: number | null } = $props();
</script>

<div class="flex min-h-11 items-center justify-between gap-3 py-2.5">
  <span class="text-muted-foreground flex min-w-0 items-center gap-2 text-sm">
    <PawPrint class="size-4 shrink-0" />
    <span class="truncate">{m.doco_pango_score_label()}</span>
  </span>
  <span class="text-foreground shrink-0 text-sm font-semibold tabular-nums">
    {score ?? m.doco_pango_score_unrated()}
  </span>
</div>
