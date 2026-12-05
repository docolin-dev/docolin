<script lang="ts">
  // Reusable Ladybird icon component for the Ladybird browser easter egg.
  // Uses `var(--destructive)` (Docolin's crimson theme token) for the wings
  // and `currentColor` for the head, antennae, center line, and spots so it
  // adapts naturally to light and dark themes without raw color literals.
  let { class: className = "size-4" }: { class?: string } = $props();
</script>

<svg
  xmlns="http://www.w3.org/2000/svg"
  viewBox="0 0 24 24"
  fill="none"
  aria-hidden="true"
  class={className}
>
  <!-- Antennae -->
  <path
    d="M9.5 6.2 7.5 3.5M14.5 6.2 16.5 3.5"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
  />
  <!-- Legs -->
  <path
    d="M5.5 11.5H3.2M5.2 15H3M6.2 18.2 4.2 19.6M18.5 11.5h2.3M18.8 15H21M17.8 18.2l2 1.4"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
  />
  <!-- Head -->
  <path d="M8.5 9.2a3.5 3.5 0 0 1 7 0Z" fill="currentColor" />
  <!-- Wing shell -->
  <path
    d="M5.5 13.4c0-3.2 2.9-5 6.5-5s6.5 1.8 6.5 5c0 4.3-2.9 7.6-6.5 7.6s-6.5-3.3-6.5-7.6Z"
    fill="var(--destructive)"
    stroke="currentColor"
    stroke-width="1.4"
  />
  <!-- Center wing seam -->
  <path d="M12 8.6v12.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
  <!-- Spots -->
  <circle cx="9.1" cy="12.6" r="1.15" fill="currentColor" />
  <circle cx="14.9" cy="12.6" r="1.15" fill="currentColor" />
  <circle cx="9.4" cy="16.7" r="1.05" fill="currentColor" />
  <circle cx="14.6" cy="16.7" r="1.05" fill="currentColor" />
</svg>
