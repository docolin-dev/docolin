<script lang="ts">
  import StatsView from "$lib/components/stats/StatsView.svelte";
  import type { PageProps } from "./$types";
  let { data }: PageProps = $props();
</script>

<StatsView {...data} class="mx-auto" />
