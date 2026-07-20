<script lang="ts">
  import { onMount } from "svelte";
  import { m } from "$paraglide/messages";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import DocoViewerNavbar from "$lib/components/DocoViewerNavbar.svelte";
  import PublicStatsView from "$lib/components/analytics/PublicStatsView.svelte";
  import type { PublicSubjectStats, UniqueYear } from "$lib/analytics/subject-stats";
  import type { PageProps } from "./$types";

  let { data }: PageProps = $props();
  let stats = $state<PublicSubjectStats | null>(null);
  let uniqueReaders = $state<UniqueYear[]>([]);
  let failed = $state(false);
  let canGoBack = $state(false);

  function goBack(): void {
    history.back();
  }

  onMount(() => {
    canGoBack = history.length > 1;
  });

  $effect(() => {
    const projectId = data.projectId;
    const controller = new AbortController();
    stats = null;
    uniqueReaders = [];
    failed = false;
    void (async () => {
      try {
        const response = await fetch(`/api/stats/project/${projectId}`, {
          credentials: "omit",
          signal: controller.signal,
        });
        if (!response.ok) {
          failed = true;
          return;
        }
        const payload = (await response.json()) as {
          stats: PublicSubjectStats;
          uniqueReaders: UniqueYear[];
        };
        stats = payload.stats;
        uniqueReaders = payload.uniqueReaders;
      } catch {
        if (!controller.signal.aborted) failed = true;
      }
    })();
    return () => {
      controller.abort();
    };
  });
</script>

<svelte:head>
  <title>{m.stats_project_meta_title()} · {data.projectName} · docolin</title>
  <meta name="description" content={m.stats_project_meta_description()} />
</svelte:head>

<DocoViewerNavbar kindSegments={[]} />
<main class="mx-auto min-h-screen w-full max-w-6xl px-6 pt-24 pb-16">
  <header class="mb-8 grid gap-8 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-end">
    <div class="max-w-3xl">
      <div class="flex min-h-11 items-center gap-3">
        {#if canGoBack}
          <button
            type="button"
            onclick={goBack}
            class="text-muted-foreground hover:text-foreground inline-flex min-h-11 items-center gap-2 font-mono text-xs leading-none tracking-[0.18em] uppercase transition-colors"
          >
            <ArrowLeft class="size-3" />
            {m.common_button_back()}
          </button>
          <span class="border-foreground/15 h-4 border-l" aria-hidden="true"></span>
        {/if}
        <p class="text-muted-foreground font-mono text-xs leading-none tracking-[0.18em] uppercase">
          {m.stats_public_eyebrow()}
        </p>
      </div>
      <h1 class="text-foreground mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">
        {m.stats_project_title()}
      </h1>
      <p class="text-foreground mt-3 text-lg">{data.organizationName} / {data.projectName}</p>
      <p class="text-muted-foreground mt-3 max-w-2xl text-sm leading-relaxed">
        {m.stats_project_description()}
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
    {#if stats !== null}
      <PublicStatsView {stats} {uniqueReaders} scope="project" />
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
