<script lang="ts">
  import { onMount } from "svelte";
  import { m } from "$paraglide/messages";
  import DocoViewerNavbar from "$lib/components/DocoViewerNavbar.svelte";
  import PublicStatsView from "$lib/components/analytics/PublicStatsView.svelte";
  import StatsViewSkeleton from "$lib/components/analytics/StatsViewSkeleton.svelte";
  import StatsHonestyPanel from "$lib/components/analytics/StatsHonestyPanel.svelte";
  import { readPublicStats } from "$lib/client/public-stats";
  import type { PublicSubjectStats } from "$lib/analytics/subject-stats";

  let payload = $state<{ stats: PublicSubjectStats } | null>(null);
  let failed = $state(false);

  onMount(() => {
    void (async () => {
      payload = await readPublicStats<{ stats: PublicSubjectStats }>("/api/stats/site");
      failed = payload === null;
    })();
  });
</script>

<svelte:head>
  <title>{m.stats_site_meta_title()}</title>
  <meta name="description" content={m.stats_site_meta_description()} />
</svelte:head>

<DocoViewerNavbar kindSegments={[]} />
<main class="mx-auto min-h-screen w-full max-w-6xl px-6 pt-24 pb-16">
  <header class="mb-8 grid gap-8 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-end">
    <div class="max-w-3xl">
      <div class="flex min-h-11 items-center gap-3">
        <p class="text-muted-foreground font-mono text-xs leading-none tracking-[0.18em] uppercase">
          {m.stats_public_eyebrow()}
        </p>
      </div>
      <h1 class="text-foreground mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">
        {m.stats_site_title()}
      </h1>
      <p class="text-muted-foreground mt-3 max-w-2xl text-sm leading-relaxed">
        {m.stats_site_description()}
      </p>
    </div>
    <StatsHonestyPanel />
  </header>

  <div class="min-h-[32rem]">
    {#if payload !== null}
      <PublicStatsView stats={payload.stats} scope="site" />
    {:else if failed}
      <!-- role="status" like the skeleton it replaces: without it a reader who was told
           "loading" is never told the load failed. -->
      <div class="border-foreground/12 border p-8 text-center" role="status">
        <p class="text-muted-foreground text-sm">{m.stats_unavailable()}</p>
      </div>
    {:else}
      <StatsViewSkeleton />
    {/if}
  </div>
</main>
