<script lang="ts">
  import { clampTouchHintPos, dropHint } from './stores/dropHint.svelte';

  // ドラッグ中の一言（落とし先の近く）。ドラッグが終わる・落とすと消える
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
    if (!dropHint.touch) return { left: dropHint.x + 16, top: dropHint.y + 20 };
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    return clampTouchHintPos(dropHint.x, dropHint.y, hintW, hintH, vw, vh);
  });
</script>

<svelte:window ondragend={hide} ondrop={hide} onkeydowncapture={(ev) => dropHint.key(ev)} onkeyupcapture={(ev) => dropHint.key(ev)} />

{#if dropHint.text}
  <div class="drop-hint" role="status" bind:this={hintEl} style:left="{pos.left}px" style:top="{pos.top}px">{dropHint.text}</div>
{/if}

<style>
  .drop-hint {
    position: fixed;
    z-index: var(--z-menu, 50);
    padding: var(--space-1) var(--space-3);
    border-radius: var(--radius-sm);
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--text);
    font-size: var(--fs-sm, 0.85em);
    pointer-events: none;
    white-space: nowrap;
    box-shadow: 0 4px 16px rgb(0 0 0 / 0.3);
  }
</style>
