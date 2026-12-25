<script lang="ts">
  import { clampTouchHintPos, dropHint } from './stores/dropHint.svelte';
  import { readDragDesignTokens } from './dragAnim';

  // ドラッグ中の一言（ドロップ先の近く）。ドラッグが終わる・落とすと消える
  const hide = (): void => dropHint.hide();
  let hintEl: HTMLDivElement | undefined = $state();
  let hintW = $state(0);
  let hintH = $state(0);
  $effect(() => {
    void dropHint.text;
    const el = hintEl;
    if (!el) {
      hintW = 0;
      hintH = 0;
      return;
    }
    hintW = el.offsetWidth;
    hintH = el.offsetHeight;
  });
  const pos = $derived.by(() => {
    const tokens = readDragDesignTokens();
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    const gap = dropHint.touch ? tokens.hintGap : tokens.hintGapMouse;
    return clampTouchHintPos(dropHint.x, dropHint.y, hintW, hintH, vw, vh, gap);
  });
</script>

<svelte:window ondragend={hide} ondrop={hide} onkeydowncapture={(ev) => dropHint.key(ev)} onkeyupcapture={(ev) => dropHint.key(ev)} />

{#if dropHint.text}
  <div class="drop-hint" role="status" bind:this={hintEl} style:left="{pos.left}px" style:top="{pos.top}px">{dropHint.text}</div>
{/if}
