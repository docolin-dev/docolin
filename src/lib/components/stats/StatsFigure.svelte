<script lang="ts">
  import { m } from "$paraglide/messages";
  import { getLocale } from "$paraglide/runtime";
  let {
    class: className,
    label,
    n,
    low,
  }: { class?: string; label: string; n: number; low: boolean } = $props();
  const fmt = $derived(new Intl.NumberFormat(getLocale()));
</script>

<div class={["row-span-2 grid min-w-0 grid-rows-subgrid", className]}>
  <dt class="text-muted-foreground self-end text-sm">{label}</dt>
  <dd class="mt-1 text-xl font-semibold tracking-tight wrap-anywhere tabular-nums @sm:text-2xl">
    {#if low}
      <span aria-hidden="true">≥ {fmt.format(n)}</span><span class="sr-only"
        >{m.stats_minimum({ n: fmt.format(n) })}</span
      >
    {:else}
      {fmt.format(n)}
    {/if}
  </dd>
</div>
