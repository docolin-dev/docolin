<script lang="ts">
  import { m } from "$paraglide/messages";
  import { localizeHref } from "$paraglide/runtime";

  import Download from "@lucide/svelte/icons/download";
  let { api, class: className }: { api: string; class?: string } = $props();

  // docolin's own docs are the "docolin" project under the "docolin" org, hence the doubled path.
  const ANALYTICS_DOCO = "/docolin/docolin/concepts/analytics";
  const PRIVACY_DOCO = "/docolin/docolin/privacy";
</script>

<footer
  id="method"
  class={[
    "border-foreground/12 text-muted-foreground flex flex-col gap-3 border-t pt-5 text-xs sm:flex-row sm:items-center sm:justify-between",
    className,
  ]}
>
  <p class="max-w-xl leading-relaxed">{m.stats_trust_summary()}</p>
  <nav class="flex flex-wrap items-center gap-x-5" aria-label={m.stats_trust_nav_label()}>
    <a
      href={localizeHref(ANALYTICS_DOCO)}
      class="hover:text-foreground inline-flex min-h-11 items-center underline-offset-4 transition-colors hover:underline"
    >
      {m.stats_trust_how_link()}
    </a>
    <a
      href={localizeHref(PRIVACY_DOCO)}
      class="hover:text-foreground inline-flex min-h-11 items-center underline-offset-4 transition-colors hover:underline"
    >
      {m.stats_trust_privacy_link()}
    </a>
    <a
      class="hover:text-foreground inline-flex min-h-11 items-center gap-2"
      download="docolin.json"
      href={api}
    >
      <Download aria-hidden="true" class="size-4" />{m.stats_json()}
    </a>
  </nav>
</footer>
