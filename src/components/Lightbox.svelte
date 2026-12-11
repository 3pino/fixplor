<script lang="ts">
  import LightboxView from '@3pino/viewer-kit-web/viewers/LightboxView.svelte';
  import { defaultViewers } from '@3pino/viewer-kit-web/viewers';
  import { isAlphaImageName } from '@3pino/explorer-kit';
  import { failureText, type HostState } from '../lib/host.svelte';
  import FixplorPdfViewer from './FixplorPdfViewer.svelte';
  import TextViewer from './TextViewer.svelte';
  import AudioViewer from './AudioViewer.svelte';
  import VideoViewer from './VideoViewer.svelte';

  // 写真・PDF・テキスト・音声・動画の拡大表示。土台（@3pino/viewer-kit-web）の表示に、
  // 本体の拡張ビューアーと Esc 閉じ（背面の一覧の選択解除を同時に動かさない）をつなぐ。
  let { host, open }: { host: HostState; open: (req: { url: string; name: string }) => Promise<void> } = $props();

  const viewers = {
    ...defaultViewers,
    pdf: FixplorPdfViewer,
    text: TextViewer,
    audio: AudioViewer,
    video: VideoViewer,
  };

  const alpha = $derived.by(() => {
    const lb = host.shell.lightbox;
    return lb !== null && (!lb.kind || lb.kind === 'image') && isAlphaImageName(lb.alt);
  });

  function onKeyCapture(ev: KeyboardEvent): void {
    if (host.shell.lightbox === null || ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation?.();
    host.shell.lightbox = null;
  }
</script>

<svelte:window onkeydowncapture={onKeyCapture} />

<LightboxView
  class={alpha ? 'lightbox-alpha' : ''}
  item={host.shell.lightbox}
  gallery={host.shell.lightboxGallery}
  {viewers}
  closeOnEscape={false}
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
</style>
