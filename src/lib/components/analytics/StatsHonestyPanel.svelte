<script lang="ts">
  import { m } from "$paraglide/messages";
</script>

<!-- The rule divides two columns, so it runs along whichever edge faces the title: above it
     when the grid stacks, beside it once there is a second column. -->
<div class="border-foreground/15 border-t pt-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-5">
  <h2 class="text-foreground text-sm font-medium">{m.stats_honesty_heading()}</h2>
  <p class="text-muted-foreground mt-2 text-sm leading-relaxed">
    {m.stats_honesty_body()}
  </p>
</div>
