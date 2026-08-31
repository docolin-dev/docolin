<script lang="ts">
  import { onMount } from "svelte";
  import { m } from "$paraglide/messages";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import DocoViewerNavbar from "$lib/components/DocoViewerNavbar.svelte";
  import PublicStatsView from "$lib/components/analytics/PublicStatsView.svelte";
  import StatsViewSkeleton from "$lib/components/analytics/StatsViewSkeleton.svelte";
  import StatsHonestyPanel from "$lib/components/analytics/StatsHonestyPanel.svelte";
  import { readPublicStats } from "$lib/client/public-stats";
  import type { PublicSubjectStats } from "$lib/analytics/subject-stats";
  import type { PageProps } from "./$types";

  let { data }: PageProps = $props();
  let stats = $state<PublicSubjectStats | null>(null);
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
    failed = false;
    void (async () => {
      const payload = await readPublicStats<{ stats: PublicSubjectStats }>(
        `/api/stats/project/${projectId}`,
        controller.signal,
      );
      // An aborted read is a project the reader has already navigated away from, not a failure.
      if (controller.signal.aborted) return;
      stats = payload?.stats ?? null;
      failed = payload === null;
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
    <StatsHonestyPanel />
  </header>

  <div class="min-h-[32rem]">
    {#if stats !== null}
      <PublicStatsView {stats} scope="project" />
    {:else if failed}
      <div class="border-foreground/12 border p-8 text-center" role="status">
        <p class="text-muted-foreground text-sm">{m.stats_unavailable()}</p>
      </div>
    {:else}
      <StatsViewSkeleton />
    {/if}
  </div>
</main>
