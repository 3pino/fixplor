<script lang="ts">
  import FileText from '@lucide/svelte/icons/file-text';
  import { fixplorPdfThumb } from '../lib/pdfViewer';

  let { url, key, thumb }: { url: string; key: string; thumb?: string } = $props();

  let el: HTMLSpanElement | undefined = $state();
  let src = $state<string | null>(null);

  $effect(() => {
    const target = el;
    const u = url;
    const k = key;
    const ready = thumb;
    src = null;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    let alive = true;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      const draw = (): void => {
        const px = Math.round(240 * Math.min(2, window.devicePixelRatio || 1));
        void fixplorPdfThumb(u, k, px).then((made) => {
          if (alive) src = made;
        });
      };
      if (!ready) return draw();
      // Drawn here only when the ready picture cannot be read
      const picture = new Image();
      picture.onload = () => {
        if (alive) src = ready;
      };
      picture.onerror = () => {
        if (alive) draw();
      };
      picture.src = ready;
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
    <!-- A moment late, so that a page already drawn never shows the icon -->
    <span class="pdf-thumb-icon pdf-thumb-late" onanimationend={(ev) => ev.currentTarget.classList.remove('pdf-thumb-late')}><FileText size={64} /></span>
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
  .pdf-thumb-icon {
    display: flex;
  }
  .pdf-thumb-late {
    animation: pdf-thumb-late 0s 0.1s both;
  }
  @keyframes pdf-thumb-late {
    from {
      visibility: hidden;
    }
  }
</style>
