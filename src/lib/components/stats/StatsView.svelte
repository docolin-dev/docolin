<script lang="ts">
  import { m } from "$paraglide/messages";
  import { localizeHref } from "$paraglide/runtime";
  import DocoViewerNavbar from "$lib/components/DocoViewerNavbar.svelte";
  import ArrowLeft from "@lucide/svelte/icons/arrow-left";
  import ArrowUpRight from "@lucide/svelte/icons/arrow-up-right";
  import StatsMethod from "./StatsMethod.svelte";
  import StatsTrustFooter from "./StatsTrustFooter.svelte";
  import DocoEvidenceContent from "./DocoEvidenceContent.svelte";
  import PublicStatsView from "./PublicStatsView.svelte";
  import { encodeDocoUrlPath } from "$lib/doco-urls";
  import type { PublicSubjectStats } from "$lib/stats/types";
  let {
    class: className,
    stats,
    root,
    path,
    api,
  }: {
    class?: string;
    stats: PublicSubjectStats;
    root: string;
    path: string;
    api: string;
  } = $props();

  const title = $derived(
    path
      ? (stats.evidence?.title ?? path)
      : root
        ? root.slice(1).split("/").join(" / ")
        : m.stats_site_title(),
  );
</script>

<svelte:head>
  <title>{title}{root ? " · " + m.stats_title() + " · docolin" : ""}</title>
  {#if path}<meta name="robots" content="noindex, follow" />{/if}
  <meta
    name="description"
    content={path
      ? m.stats_record_description()
      : root
        ? m.stats_project_meta_description()
        : m.stats_site_meta_description()}
  />
</svelte:head>
<DocoViewerNavbar kindSegments={[]} />
<main class={["min-h-screen w-full max-w-6xl px-4 pt-20 pb-12 sm:px-6 sm:pt-24", className]}>
  <header class="mb-5 sm:mb-8">
    {#if root}
      <nav
        class="text-muted-foreground mb-2 flex flex-wrap items-center justify-between gap-x-4 text-sm"
        aria-label={m.stats_title()}
      >
        <a
          href={localizeHref(path ? root + "/" + encodeDocoUrlPath(path) : "/stats")}
          class="hover:text-foreground inline-flex min-h-11 items-center gap-2 transition-colors"
        >
          <ArrowLeft class="size-4" aria-hidden="true" />
          {path ? m.stats_back_to_doco() : m.stats_site_title()}
        </a>
        {#if path}
          <a
            href={localizeHref("/stats" + root)}
            class="hover:text-foreground inline-flex min-h-11 items-center gap-2 transition-colors"
          >
            <span class="sm:hidden">{m.stats_project()}</span><span class="hidden sm:inline"
              >{m.stats_view_project_analytics()}</span
            ><ArrowUpRight class="size-4" aria-hidden="true" />
          </a>
        {/if}
      </nav>
    {/if}
    <div class="flex items-start justify-between gap-3 sm:items-center sm:gap-6">
      <h1
        class="text-foreground min-w-0 self-center text-2xl font-semibold tracking-tight wrap-anywhere sm:text-4xl"
      >
        {title}
      </h1>
      <StatsMethod />
    </div>
  </header>
  {#key root + "/" + path}
    {#if path}<DocoEvidenceContent
        {stats}
        unratedClass="mb-6"
        scoreClass="mb-8"
      />{:else}<PublicStatsView {stats} />{/if}
  {/key}
  <StatsTrustFooter class="mt-10" {api} />
</main>
