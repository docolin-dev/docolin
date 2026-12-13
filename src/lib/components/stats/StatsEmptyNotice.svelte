<script lang="ts">
  import type { Component } from "svelte";

  let {
    class: className,
    title,
    body,
    icon: Icon,
  }: {
    class?: string;
    title: string;
    body: string;
    icon: Component<{ class?: string; "aria-hidden"?: "true" }>;
  } = $props();
</script>

<!-- border-t only. Whatever follows a stats section opens with its own rule, so a bottom border
     here draws a second line a few pixels above it. -->
<div
  class={[
    "border-foreground/12 flex flex-col items-center border-t px-6 py-12 text-center",
    className,
  ]}
>
  <Icon class="text-muted-foreground/50 size-6" aria-hidden="true" />
  <p class="text-foreground mt-3 text-sm font-medium">{title}</p>
  <p class="text-muted-foreground mt-2 max-w-md text-sm leading-relaxed">{body}</p>
</div>
