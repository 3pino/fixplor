<script lang="ts">
  import ZoomIn from '@lucide/svelte/icons/zoom-in';
  import ZoomOut from '@lucide/svelte/icons/zoom-out';
  import { tick, untrack } from 'svelte';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import Loader from '@3pino/ui-kit-web/Loader.svelte';
  import { PDF_DOUBLE_TAP_ZOOM, PDF_MAX_ZOOM, PDF_MIN_ZOOM, anchoredScroll, clampZoom, stepZoom } from '@3pino/viewer-kit-web/viewers/pdfZoom';
  import { loadPdfjs } from '@3pino/viewer-kit-web/viewers/pdfjs';
  import { zoomGesture, type GestureFrame } from '@3pino/app-kit-web/core/zoomGesture';
  import type { ViewerProps } from '@3pino/viewer-kit-web/viewers/types';
  import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
  import { pdfDocOptions } from '../lib/pdfViewer';

  // PDF viewer with CMaps, standard fonts, and system fonts.
  let { src, active, onzoom, errorText }: ViewerProps = $props();
  const defaultErrorText = (): string => 'ファイルを読み込めませんでした';

  const PAGE_INSET_X = 16;
  const PAGE_INSET_Y = 8;
  const MAX_CANVAS_SIDE = 4096;

  let doc = $state.raw<PDFDocumentProxy | null>(null);
  let count = $state(0);
  let ratios = $state<Record<number, number>>({});
  let error = $state<string | null>(null);
  let firstPaint = $state(false);
  let zoom = $state(PDF_MIN_ZOOM);
  let scroller: HTMLDivElement | undefined = $state();
  let pagesEl: HTMLDivElement | undefined = $state();
  let scrollerWidth = $state(0);
  let scrollerHeight = $state(0);

  function pageWidth(ratio: number): number {
    const width = scrollerWidth - PAGE_INSET_X * 2;
    const height = scrollerHeight - PAGE_INSET_Y * 2;
    return Math.max(0, Math.min(width, height / ratio)) * zoom;
  }

  $effect(() => {
    const url = src;
    let alive = true;
    let destroy: (() => Promise<void>) | null = null;
    doc = null;
    count = 0;
    ratios = {};
    error = null;
    firstPaint = false;
    zoom = PDF_MIN_ZOOM;
    void (async () => {
      const pdfjs = await loadPdfjs();
      if (!alive) return;
      const task = pdfjs.getDocument(pdfDocOptions(url));
      destroy = () => task.destroy();
      const d = await task.promise;
      const first = (await d.getPage(1)).getViewport({ scale: 1 });
      if (!alive) return;
      ratios[1] = first.height / first.width;
      count = d.numPages;
      doc = d;
    })().catch((e) => {
      if (alive) error = errorText ? errorText(e) : defaultErrorText();
    });
    return () => {
      alive = false;
      void destroy?.();
    };
  });

  function page(canvas: HTMLCanvasElement, arg: { doc: PDFDocumentProxy; n: number; width: number }) {
    let cur = arg;
    let visible = false;
    let drawing: typeof arg | undefined;
    let task: RenderTask | null = null;

    async function draw(): Promise<void> {
      if (cur.width <= 0 || (!visible && cur.n !== 1) || drawing === cur) return;
      const request = drawing = cur;
      const { doc: d, n, width } = request;
      task?.cancel();
      task = null;
      try {
        const p = await d.getPage(n);
        if (drawing !== request || cur !== request) return;
        const base = p.getViewport({ scale: 1 });
        const ratio = base.height / base.width;
        ratios[n] = ratio;
        // A mixed-size document starts with page one's ratio as an estimate. Let the
        // action update to this page's fitted width before drawing at the new size.
        if (pageWidth(ratio) !== width) return;
        const px = Math.min(width * Math.min(2, window.devicePixelRatio || 1), MAX_CANVAS_SIDE / Math.max(1, ratio));
        const viewport = p.getViewport({ scale: px / base.width });
        // Keep the old frame until the next one is complete. Prepare page one even offscreen.
        const frame = document.createElement('canvas');
        frame.width = Math.ceil(viewport.width);
        frame.height = Math.ceil(viewport.height);
        const ctx = frame.getContext('2d');
        const target = canvas.getContext('2d');
        if (!ctx || !target) throw new Error('Canvas unavailable');
        task = p.render({ canvasContext: ctx, viewport, background: '#fff' });
        await task.promise;
        if (drawing !== request || cur !== request) return;
        canvas.width = frame.width;
        canvas.height = frame.height;
        target.drawImage(frame, 0, 0);
        if (n === 1) firstPaint = true;
      } catch (e) {
        if (drawing === request && n === 1 && !firstPaint) {
          error = errorText ? errorText(e) : defaultErrorText();
        }
      }
    }

    const io =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(
            (entries) => {
              visible = entries.some((e) => e.isIntersecting);
              void draw();
            },
            { root: scroller, rootMargin: '600px 0px' },
          );
    if (io) io.observe(canvas);
    else visible = true;
    void draw();
    return {
      update(next: { doc: PDFDocumentProxy; n: number; width: number }) {
        if (next.doc === cur.doc && next.width === cur.width) return;
        cur = next;
        void draw();
      },
      destroy() {
        drawing = undefined;
        io?.disconnect();
        task?.cancel();
      },
    };
  }

  function setZoom(next: number, anchor?: { x: number; y: number }): void {
    const z = clampZoom(next);
    const el = scroller;
    if (!el || Math.abs(z - zoom) < 0.001) return;
    const a = anchor ?? { x: el.clientWidth / 2, y: el.clientHeight / 2 };
    const to = anchoredScroll({ left: el.scrollLeft, top: el.scrollTop }, a, z / zoom);
    zoom = z;
    void tick().then(() => {
      el.scrollLeft = to.left;
      el.scrollTop = to.top;
    });
  }

  let preview: { zoom: number; mid: { x: number; y: number } } | null = null;
  let previewScale = 1;
  let wheelTimer: ReturnType<typeof setTimeout> | undefined;
  const WHEEL_SETTLE_MS = 160;

  function showPreview(scale: number): void {
    if (!pagesEl || !scroller || !preview) return;
    previewScale = clampZoom(preview.zoom * scale) / preview.zoom;
    const ox = scroller.scrollLeft + preview.mid.x - pagesEl.offsetLeft;
    const oy = scroller.scrollTop + preview.mid.y - pagesEl.offsetTop;
    pagesEl.style.transformOrigin = `${ox}px ${oy}px`;
    pagesEl.style.transform = previewScale === 1 ? '' : `scale(${previewScale})`;
  }

  function commitPreview(): void {
    clearTimeout(wheelTimer);
    if (!preview) return;
    const { zoom: from, mid } = preview;
    const scale = previewScale;
    if (pagesEl) pagesEl.style.transform = '';
    preview = null;
    previewScale = 1;
    setZoom(from * scale, mid);
  }

  const gesture = {
    start: (f: GestureFrame) => {
      commitPreview();
      if (active && f.count >= 2) preview = { zoom, mid: f.mid };
    },
    move: (first: GestureFrame, now: GestureFrame) => {
      if (preview && now.count >= 2) showPreview(now.dist / Math.max(1, first.dist));
    },
    end: () => commitPreview(),
    tap: (p: { x: number; y: number }, double: boolean) => {
      if (active && double) setZoom(zoom > PDF_MIN_ZOOM + 0.01 ? PDF_MIN_ZOOM : PDF_DOUBLE_TAP_ZOOM, p);
    },
    wheel: (factor: number, p: { x: number; y: number }) => {
      if (!active) return;
      if (!preview) preview = { zoom, mid: p };
      showPreview(previewScale * factor);
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(commitPreview, WHEEL_SETTLE_MS);
    },
  };

  const zoomed = $derived(zoom > PDF_MIN_ZOOM + 0.001);
  $effect(() => {
    const z = zoomed;
    untrack(() => onzoom?.(z));
  });

  $effect(() => {
    if (active) return;
    untrack(() => {
      commitPreview();
      zoom = PDF_MIN_ZOOM;
      if (scroller) scroller.scrollTop = 0;
    });
  });
</script>

<div class="pdf-viewer scroll scroll-x" class:pdf-viewer-zoomed={zoomed}
  style:--pdf-page-inset-x="{PAGE_INSET_X}px" style:--pdf-page-inset-y="{PAGE_INSET_Y}px"
  bind:this={scroller} bind:clientWidth={scrollerWidth} bind:offsetHeight={scrollerHeight} use:zoomGesture={gesture}>
  {#if error}
    <p class="pdf-viewer-status" role="alert">PDF を開けませんでした: {error}</p>
  {:else}
    {#if !firstPaint}<Loader center class="pdf-viewer-loading" />{/if}
    {#if doc}
      <div class="pdf-viewer-pages" class:pdf-viewer-unpainted={!firstPaint} bind:this={pagesEl}>
        {#each { length: count } as _, i (i)}
          {@const n = i + 1}
          {@const ratio = ratios[n] ?? ratios[1] ?? Math.SQRT2}
          {@const width = pageWidth(ratio)}
          <canvas
            class="pdf-viewer-page"
            aria-label="{n} ページ目"
            style:width="{width}px"
            style:aspect-ratio="1 / {ratio}"
            use:page={{ doc, n, width }}
          ></canvas>
        {/each}
      </div>
    {/if}
  {/if}
</div>
{#if doc && firstPaint && active && !error}
  <div class="pdf-viewer-zoom">
    <span class="pdf-viewer-count">{count} ページ</span>
    <IconButton label="縮小" disabled={zoom <= PDF_MIN_ZOOM} onclick={() => setZoom(stepZoom(zoom, -1))}><ZoomOut size={20} /></IconButton>
    <IconButton label="拡大" disabled={zoom >= PDF_MAX_ZOOM} onclick={() => setZoom(stepZoom(zoom, 1))}><ZoomIn size={20} /></IconButton>
  </div>
{/if}

<style>
  .pdf-viewer {
    position: absolute;
    inset: calc(env(safe-area-inset-top) + 52px) 0 env(safe-area-inset-bottom);
    scrollbar-gutter: stable;
    overscroll-behavior: contain;
    touch-action: pan-y;
  }
  .pdf-viewer-zoomed {
    touch-action: pan-x pan-y;
  }
  .pdf-viewer-pages {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-6);
    width: 100%;
    padding: var(--pdf-page-inset-y) var(--pdf-page-inset-x);
    box-sizing: border-box;
  }
  .pdf-viewer:not(.pdf-viewer-zoomed) .pdf-viewer-page { max-width: 100%; }
  .pdf-viewer-zoomed .pdf-viewer-pages {
    width: max-content;
    min-width: 100%;
    padding-bottom: 72px;
  }
  .pdf-viewer-unpainted { visibility: hidden; }
  .pdf-viewer :global(.pdf-viewer-loading) { position: absolute; inset: 0; color: var(--on-scrim); }
  .pdf-viewer-page {
    display: block;
    border-radius: var(--radius-xs);
    box-shadow: var(--shadow-media);
  }
  .pdf-viewer-status {
    margin: var(--space-8) var(--space-7);
    text-align: center;
    color: var(--on-scrim);
    overflow-wrap: anywhere;
  }
  .pdf-viewer-zoom {
    position: absolute;
    right: var(--space-7);
    bottom: calc(env(safe-area-inset-bottom) + var(--space-7));
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2) var(--space-1) var(--space-4);
    border-radius: var(--radius-sm);
    background: var(--scrim-strong);
    color: var(--on-scrim);
  }
  .pdf-viewer-zoom > :global(.icon-btn) {
    color: inherit;
  }
  .pdf-viewer-count {
    font-size: var(--fs-sm);
  }
</style>
