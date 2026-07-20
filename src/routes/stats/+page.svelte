<script lang="ts">
  import { onMount } from "svelte";
  import { m } from "$paraglide/messages";
  import DocoViewerNavbar from "$lib/components/DocoViewerNavbar.svelte";
  import PublicStatsView from "$lib/components/analytics/PublicStatsView.svelte";
  import type { PublicSubjectStats, UniqueYear } from "$lib/analytics/subject-stats";

  let payload = $state<{
    stats: PublicSubjectStats;
    uniqueReaders: UniqueYear[];
  } | null>(null);
  let failed = $state(false);

  onMount(() => {
    void (async () => {
      // Network failures are unavoidable at this boundary and become the
      // localized unavailable state instead of an unhandled rejection.
      try {
        const response = await fetch("/api/stats/site");
        if (!response.ok) {
          failed = true;
          return;
        }
        payload = (await response.json()) as typeof payload;
      } catch {
        failed = true;
      }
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
    <!-- The rule divides two columns, so it runs along whichever edge faces the title: above it
         when the grid stacks, beside it once there is a second column. -->
    <div class="border-foreground/15 border-t pt-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-5">
      <h2 class="text-foreground text-sm font-medium">{m.stats_honesty_heading()}</h2>
      <p class="text-muted-foreground mt-2 text-sm leading-relaxed">
        {m.stats_honesty_body()}
      </p>
    </div>
  </header>

  <div class="min-h-[32rem]">
    {#if payload !== null}
      <PublicStatsView stats={payload.stats} uniqueReaders={payload.uniqueReaders} scope="site" />
    {:else if failed}
      <div class="border-foreground/12 border p-8 text-center">
        <p class="text-muted-foreground text-sm">{m.stats_unavailable()}</p>
      </div>
    {:else}
      <!-- Mirrors the loaded tile grid exactly: five metrics, the same min-height and the same
           2-column wrap with the odd one spanning, so nothing moves when the data lands. -->
      <div class="@container" aria-label={m.stats_loading()}>
        <div class="border-foreground/12 grid animate-pulse grid-cols-2 border @3xl:grid-cols-5">
          {#each [0, 1, 2, 3, 4] as item (item)}
            <div
              class="border-foreground/10 min-h-24 px-4 py-4 sm:px-5 {item % 2 === 0 && item < 4
                ? 'border-r @3xl:border-r-0'
                : ''} {item < 4 ? 'border-b @3xl:border-b-0' : ''} {item > 0
                ? '@3xl:border-l'
                : ''} {item === 4 ? 'col-span-2 @3xl:col-span-1' : ''}"
            >
              <div class="bg-muted h-3 w-20"></div>
              <div class="bg-muted mt-3 h-7 w-24"></div>
            </div>
          {/each}
        </div>
      </div>
    {/if}
  </div>
</main>
