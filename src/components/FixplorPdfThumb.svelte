<script lang="ts">
  import FileText from '@lucide/svelte/icons/file-text';
  import { fixplorPdfThumb } from '../lib/pdfViewer';

  let { url, key }: { url: string; key: string } = $props();

  let el: HTMLSpanElement | undefined = $state();
  let src = $state<string | null>(null);

  $effect(() => {
    const target = el;
    const u = url;
    const k = key;
    src = null;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    let alive = true;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      const px = Math.round(240 * Math.min(2, window.devicePixelRatio || 1));
      void fixplorPdfThumb(u, k, px).then((made) => {
        if (alive) src = made;
      });
    }, { rootMargin: '200px' });
    io.observe(target);
    return () => {
      alive = false;
      io.disconnect();
    };
  });
</script>

<span bind:this={el} class="pdf-thumb">
  {#if src}
    <img {src} alt="" decoding="async" />
  {:else}
    <FileText size={64} />
  {/if}
</span>

<style>
  .pdf-thumb {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
  }
  .pdf-thumb img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
</style>
