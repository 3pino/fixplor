<script lang="ts">
  import { untrack } from 'svelte';
  import type { ViewerProps } from '@3pino/viewer-kit-web/viewers/types';

  let { src, active }: ViewerProps = $props();
  let videoEl: HTMLVideoElement | undefined = $state();

  $effect(() => {
    if (!active) untrack(() => videoEl?.pause());
  });
</script>

<div class="video-viewer">
  <!-- svelte-ignore a11y_media_has_caption -->
  <video bind:this={videoEl} class="video-viewer-player" controls playsinline {src} preload="metadata"></video>
</div>

<style>
  .video-viewer {
    position: absolute;
    inset: calc(env(safe-area-inset-top) + 52px) var(--space-4) calc(env(safe-area-inset-bottom) + var(--space-4));
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .video-viewer-player {
    max-width: 100%;
    max-height: 100%;
    border-radius: var(--radius-xs);
    background: #000;
    outline: none;
  }
</style>
