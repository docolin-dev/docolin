<script lang="ts">
  import clouds from "$lib/assets/hero/clouds.svg?no-inline";
  import grass from "$lib/assets/hero/grass.svg?no-inline";
  import land from "$lib/assets/hero/land.svg?no-inline";
  import pangolin from "$lib/assets/hero/pangolin.svg?no-inline";
  import stars from "$lib/assets/hero/stars.svg";

  // From back to front. The names are the classes that place them.
  const drawings = Object.entries({ clouds, land, pangolin, grass });
</script>

<div class="sky absolute inset-0">
  <div class="scene">
    <img src={stars} alt="" class="absolute inset-0 hidden w-full dark:block" />
    <!-- Each file holds the day and the night colours, and `#night` picks the night. Both are in
         the page and CSS shows one, so a theme switch needs no fetch. -->
    {#each drawings as [name, src] (name)}
      <div class={name}>
        <img {src} alt="" class="w-full dark:hidden" />
        <img src="{src}#night" alt="" class="hidden w-full dark:block" />
      </div>
    {/each}
  </div>
</div>

<style>
  .sky {
    container-type: size;
    background: #a6ddf8;
  }

  :global(.dark) .sky {
    background: #132543;
  }

  /* Covers the hero and stands on its bottom edge. A narrow window crops the sides, and there the
     scene moves right until Pango lines up with the text margin. */
  .scene {
    --width: max(100cqw, 100cqh * 16 / 9);
    position: absolute;
    bottom: 0;
    left: max(50% - var(--width) / 2, var(--spacing) * 6 - var(--width) * 346 / 2048);
    width: var(--width);
    aspect-ratio: 16 / 9;
  }

  /* Placed in the 2048 x 1152 units of the drawing. */
  .clouds,
  .land,
  .pangolin,
  .grass {
    position: absolute;
  }

  .clouds {
    top: calc(500 / 1152 * 100%);
    width: 100%;
  }

  .land {
    bottom: 0;
    width: 100%;
  }

  .pangolin {
    bottom: calc(152 / 1152 * 100%);
    left: calc(346 / 2048 * 100%);
    width: calc(235 / 2048 * 100%);
    /* The feet stay on the rock while it breathes. */
    transform-origin: 50% 69%;
  }

  /* A little wider than the scene, so no edge shows when it bends. */
  .grass {
    bottom: 0;
    left: calc(-16 / 2048 * 100%);
    width: calc(2080 / 2048 * 100%);
    transform-origin: bottom;
  }

  @media (prefers-reduced-motion: no-preference) {
    .pangolin {
      animation: breathe 6s ease-in-out infinite;
    }

    .grass {
      animation: wind 14s ease-in-out infinite;
    }
  }

  @keyframes breathe {
    0%,
    70%,
    100% {
      transform: none;
    }
    32% {
      transform: scale(1.004, 1.016);
    }
  }

  /* One soft gust, then it is still for a while. */
  @keyframes wind {
    0%,
    60%,
    100% {
      transform: none;
    }
    14% {
      transform: skewX(-1.3deg);
    }
    26% {
      transform: skewX(-0.5deg);
    }
    38% {
      transform: skewX(-1deg);
    }
  }
</style>
