<script lang="ts">
  import { m } from "$paraglide/messages";
  import { localizeHref } from "$paraglide/runtime";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import ArrowUpRight from "@lucide/svelte/icons/arrow-up-right";
  import DocoViewerNavbar from "$lib/components/DocoViewerNavbar.svelte";
  import DocoEvidenceContent from "$lib/components/analytics/DocoEvidenceContent.svelte";
  import type { DocoStatsResponse } from "$lib/analytics/public-stats";
  import type { PageProps } from "./$types";

  let { data }: PageProps = $props();
  let stats = $state<DocoStatsResponse | null>(null);
  let failed = $state(false);

  $effect(() => {
    const docoId = data.docoId;
    const controller = new AbortController();
    stats = null;
    failed = false;
    void (async () => {
      try {
        const response = await fetch(`/api/stats/doco/${docoId}`, {
          credentials: "omit",
          signal: controller.signal,
        });
        if (!response.ok) {
          failed = true;
          return;
        }
        stats = (await response.json()) as DocoStatsResponse;
      } catch {
        // Fetch can fail at the network boundary. Keep the public shell intact
        // and replace its reserved content area with a localized error.
        if (!controller.signal.aborted) failed = true;
      }
    })();
    return () => {
      controller.abort();
    };
  });
</script>

<svelte:head>
  <title>{m.stats_record_title()} · {data.title} · docolin</title>
  <meta name="description" content={m.stats_record_description()} />
</svelte:head>

<DocoViewerNavbar kindSegments={data.kindSegments} />
<main class="mx-auto min-h-screen w-full max-w-6xl px-6 pt-24 pb-16">
  <header class="mb-8">
    <div class="flex min-h-11 flex-wrap items-center justify-between gap-3">
      <div class="flex min-h-11 items-center gap-3">
        <a
          href={localizeHref(data.docoHref)}
          class="text-muted-foreground hover:text-foreground inline-flex min-h-11 items-center gap-2 font-mono text-xs leading-none tracking-[0.18em] uppercase transition-colors"
        >
          <ArrowLeft class="size-3" />
          {m.stats_back_to_doco()}
        </a>
        <span class="border-foreground/15 h-4 border-l" aria-hidden="true"></span>
        <p class="text-muted-foreground font-mono text-xs leading-none tracking-[0.18em] uppercase">
          {m.stats_public_record_eyebrow()}
        </p>
      </div>
      <a
        href={localizeHref(data.projectStatsHref)}
        class="text-primary hover:text-primary/80 inline-flex min-h-11 items-center gap-2 font-mono text-xs leading-none tracking-[0.18em] uppercase transition-colors"
      >
        {m.stats_view_project_analytics()}
        <ArrowUpRight class="size-3" />
      </a>
    </div>
    <div class="mt-3 grid gap-8 lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start">
      <div class="max-w-3xl">
        <h1 class="text-foreground text-3xl font-semibold tracking-tight sm:text-4xl">
          {m.stats_record_title()}
        </h1>
        <p class="text-foreground mt-3 text-lg">{data.title}</p>
        <p class="text-muted-foreground mt-3 max-w-2xl text-sm leading-relaxed">
          {m.stats_record_description()}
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
    </div>
  </header>

  <div class="min-h-[38rem]">
    {#if stats !== null}
      <DocoEvidenceContent {stats} />
    {:else if failed}
      <p class="text-muted-foreground border-foreground/12 border-y py-8 text-sm">
        {m.stats_unavailable()}
      </p>
    {:else}
      <div class="animate-pulse" aria-label={m.stats_loading()}>
        <div class="bg-muted h-6 w-44"></div>
        <div class="bg-muted mt-3 h-3 w-full max-w-lg"></div>
        <div class="border-foreground/10 mt-5 h-44 border-y"></div>
      </div>
    {/if}
  </div>
</main>
