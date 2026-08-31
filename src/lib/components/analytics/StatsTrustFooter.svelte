<script lang="ts">
  import { m } from "$paraglide/messages";
  import { localizeHref } from "$paraglide/runtime";

  // docolin's own docs are the "docolin" project under the "docolin" org, hence the doubled path.
  const ANALYTICS_DOCO = "/docolin/docolin/concepts/analytics";
  const PRIVACY_DOCO = "/docolin/docolin/privacy";
</script>

<footer
  class="border-foreground/12 text-muted-foreground mt-10 flex flex-col gap-3 border-t pt-5 text-xs sm:flex-row sm:items-center sm:justify-between"
>
  <p class="max-w-xl leading-relaxed">{m.stats_trust_summary()}</p>
  <nav class="flex shrink-0 items-center gap-5" aria-label={m.stats_trust_nav_label()}>
    <a
      href={localizeHref(ANALYTICS_DOCO)}
      class="hover:text-foreground underline-offset-4 transition-colors hover:underline"
    >
      {m.stats_trust_how_link()}
    </a>
    <a
      href={localizeHref(PRIVACY_DOCO)}
      class="hover:text-foreground underline-offset-4 transition-colors hover:underline"
    >
      {m.stats_trust_privacy_link()}
    </a>
  </nav>
</footer>
