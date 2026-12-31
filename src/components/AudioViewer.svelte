<script lang="ts">
  import Music from '@lucide/svelte/icons/music';
  import { untrack } from 'svelte';
  import { loadAudioCover } from '@3pino/explorer-kit';
  import type { ViewerProps } from '@3pino/viewer-kit-web/viewers/types';

  let { src, alt, active }: ViewerProps = $props();
  let cover = $state<string | null>(null);
  let audioEl: HTMLAudioElement | undefined = $state();

  $effect(() => {
    const url = src;
    cover = null;
    const ac = new AbortController();
    void loadAudioCover(url, url, ac.signal).then((u) => {
      if (!ac.signal.aborted) cover = u;
    }).catch(() => {});
    return () => ac.abort();
  });

  $effect(() => {
    if (!active) untrack(() => audioEl?.pause());
  });
</script>

<div class="audio-viewer">
  <div class="audio-viewer-card">
    <div class="audio-viewer-art">
      {#if cover}
        <img src={cover} alt={alt} />
      {:else}
        <Music size={64} />
      {/if}
    </div>
    <div class="audio-viewer-name">{alt}</div>
    <!-- 「⋮」のダウンロードは出さない -->
    <audio bind:this={audioEl} class="audio-viewer-player" controls controlslist="nodownload" {src} preload="metadata"></audio>
  </div>
</div>

<style>
  .audio-viewer {
    position: absolute;
    inset: calc(env(safe-area-inset-top) + 52px) 0 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-6);
  }
  .audio-viewer-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-5);
    width: min(420px, 100%);
    padding: var(--space-6);
    border-radius: var(--radius-md);
    background: var(--surface, rgb(24 24 28 / 0.92));
    color: var(--text, #f4f4f6);
    border: 1px solid var(--border, rgb(255 255 255 / 0.14));
  }
  .audio-viewer-art {
    width: 220px;
    height: 220px;
    border-radius: var(--radius-sm);
    background: var(--surface-2, rgb(255 255 255 / 0.06));
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    color: var(--text-muted, #aaa);
  }
  .audio-viewer-art img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .audio-viewer-name {
    font-size: var(--fs-md);
    font-weight: 500;
    text-align: center;
    overflow-wrap: anywhere;
  }
  .audio-viewer-player {
    width: 100%;
  }
</style>
