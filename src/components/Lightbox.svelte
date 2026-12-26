<script lang="ts">
  import LightboxView from '@3pino/viewer-kit-web/viewers/LightboxView.svelte';
  import { defaultViewers } from '@3pino/viewer-kit-web/viewers';
  import { cachedAlphaTone, isAlphaImageName, probeAlphaUrlTone, type CheckerTone } from '@3pino/explorer-kit';
  import { failureText, type HostState } from '../lib/host.svelte';
  import FixplorPdfViewer from './FixplorPdfViewer.svelte';
  import AudioViewer from './AudioViewer.svelte';
  import VideoViewer from './VideoViewer.svelte';

  // 写真・PDF・テキスト・音声・動画の拡大表示。土台（@3pino/viewer-kit-web）の表示に、
  // 本体の拡張ビューアーをつなぎ、背面の一覧にキーを渡さない。
  let { host, open }: { host: HostState; open: (req: { url: string; name: string }) => Promise<void> } = $props();

  const viewers = {
    ...defaultViewers,
    pdf: FixplorPdfViewer,
    audio: AudioViewer,
    video: VideoViewer,
  };

  const alpha = $derived.by(() => {
    const lb = host.shell.lightbox;
    return lb !== null && (!lb.kind || lb.kind === 'image') && isAlphaImageName(lb.alt);
  });
  let alphaTone = $state<CheckerTone>('light');
  $effect(() => {
    const lb = host.shell.lightbox;
    if (!alpha || !lb) {
      alphaTone = 'light';
      return;
    }
    alphaTone = cachedAlphaTone(lb.src) ?? 'light';
    return probeAlphaUrlTone(lb.src, (tone) => {
      alphaTone = tone;
    });
  });

  // 拡大表示を開いたら、後ろのプレビューの欄の再生は止める（音が重ならないように）
  $effect(() => {
    if (host.shell.lightbox === null) return;
    for (const media of document.querySelectorAll<HTMLMediaElement>('.app video, .app audio')) media.pause();
  });

  function onKeyCapture(ev: KeyboardEvent): void {
    const item = host.shell.lightbox;
    // 全画面の間（動画）は、キーを WebView の操作に任せる（Escape は、全画面を終える）
    if (item === null || document.fullscreenElement) return;
    // 修飾なしの左右はビューアーに渡す。伝播を止めると Svelte が後続のキャプチャ処理を呼ばない。
    if ((ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') && !ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey && !ev.isComposing) return;
    // 動画の Space（再生と一時停止）は、ビューアーとプレイヤーに渡す
    if (ev.key === ' ' && item.kind === 'video') return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (ev.key === 'Escape' && !ev.isComposing) host.shell.lightbox = null;
  }
</script>

<svelte:window onkeydowncapture={onKeyCapture} />

<LightboxView
  class={alpha ? (alphaTone === 'dark' ? 'lightbox-alpha lightbox-alpha-dark' : 'lightbox-alpha') : ''}
  item={host.shell.lightbox}
  gallery={host.shell.lightboxGallery}
  {viewers}
  closeOnEscape={false}
  openLabel="既定のアプリで開く"
  ondownload={(ev, item) => {
    ev.preventDefault();
    void open({ url: item.downloadUrl, name: item.alt });
    return true;
  }}
  errorText={failureText}
  onchange={(item) => (host.shell.lightbox = item)}
  onclose={() => (host.shell.lightbox = null)}
/>

<style>
  /* Keep the same compositing layer when the slide becomes current and the track resets. */
  :global(.lightbox-track) { will-change: transform; }
  /* Keep preparing the next file offscreen, but do not expose its viewer until it is current. */
  :global(.lightbox-slide:not(.lightbox-slide-current) > *) { opacity: 0; }
  /* Use the same overlay while sliding and while the current viewer is still loading. */
  :global(.lightbox-slide:not(.lightbox-slide-current)::after),
  :global(.lightbox-slide:has(.pdf-viewer-loading, .text-viewer-status:not([role='alert']))::after) {
    content: '読み込み中…' / '';
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    pointer-events: none;
    color: var(--on-scrim);
  }
  /* Keep the viewer's status available to assistive technology without painting it twice. */
  :global(.lightbox-slide .pdf-viewer-loading),
  :global(.lightbox-slide .text-viewer-status:not([role='alert'])) {
    opacity: 0;
  }
  :global(.lightbox-alpha .image-viewer-image) {
    background-color: #ffffff;
    background-image:
      linear-gradient(45deg, #d8d8dc 25%, transparent 25%),
      linear-gradient(-45deg, #d8d8dc 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, #d8d8dc 75%),
      linear-gradient(-45deg, transparent 75%, #d8d8dc 75%);
    background-size: 16px 16px;
    background-position:
      0 0,
      0 8px,
      8px -8px,
      -8px 0;
  }
  :global(.lightbox-alpha.lightbox-alpha-dark .image-viewer-image) {
    background-color: #16161a;
    background-image:
      linear-gradient(45deg, #4a4a52 25%, transparent 25%),
      linear-gradient(-45deg, #4a4a52 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, #4a4a52 75%),
      linear-gradient(-45deg, transparent 75%, #4a4a52 75%);
  }
</style>
