<script lang="ts">
  import { dropHint } from './stores/dropHint.svelte';

  // ドラッグ中の一言（落とし先の近く）。ドラッグが終わる・落とすと消える
  const hide = (): void => dropHint.hide();
</script>

<svelte:window ondragend={hide} ondrop={hide} onkeydowncapture={(ev) => dropHint.key(ev)} onkeyupcapture={(ev) => dropHint.key(ev)} />

{#if dropHint.text}
  <div class="drop-hint" role="status" style:left="{dropHint.x + 16}px" style:top="{dropHint.y + 20}px">{dropHint.text}</div>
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
