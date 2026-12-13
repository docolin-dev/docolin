<script lang="ts">
  import type { Snippet } from "svelte";
  import { readPublicStats } from "$lib/client/public-stats";

  let { id, href, children }: { id: string; href: string; children: Snippet } = $props();
  let verified = $state<{ id: string; href: string } | null>(null);
  // An open tab can outlive the owner of a path, even on the latest version.
  // Verify the ID on every panel open before linking to the current path.
  $effect(() => {
    const controller = new AbortController();
    const path = href,
      expected = id;
    verified = null;
    void readPublicStats<{ docoId: string }>(
      "/api/stats/owner/" + path.slice("/stats/".length),
      controller.signal,
    ).then((owner) => {
      if (!controller.signal.aborted && owner?.docoId === expected)
        verified = { id: expected, href: path };
    });
    return () => {
      controller.abort();
    };
  });
</script>

{#if verified?.id === id && verified.href === href}
  {@render children()}
{/if}
