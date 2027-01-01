<script lang="ts">
  import { bridge } from './pdfThumbBridge';

  // pdf.js はプラグインに入れないので、描くのは本体（ui.renderPdfThumb）
  let { url, key }: { url: string; key: string } = $props();
  let el: HTMLSpanElement | undefined = $state();

  $effect(() => {
    const target = el;
    const u = url;
    const k = key;
    if (!target) return;
    return bridge.render?.(target, { url: u, key: k });
  });
</script>

<span bind:this={el} class="fxp-pdf-thumb"></span>

<style>
  .fxp-pdf-thumb {
    display: block;
    width: 100%;
    height: 100%;
  }
</style>
