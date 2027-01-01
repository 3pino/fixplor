<script lang="ts">
  import { onMount } from 'svelte';
  import { tooltip } from '@3pino/ui-kit-web/tooltip';
  import Minus from '@lucide/svelte/icons/minus';
  import Square from '@lucide/svelte/icons/square';
  import Copy from '@lucide/svelte/icons/copy';
  import X from '@lucide/svelte/icons/x';
  import { isWindowMaximized, minimizeWindow, onWindowResized, quitWindow, toggleMaximizeWindow } from '../lib/windowControls';

  let maximized = $state(false);

  onMount(() => {
    let off: (() => void) | undefined;
    let gone = false;
    const sync = (): void => void isWindowMaximized().then((m) => (maximized = m)).catch(() => {});
    sync();
    void onWindowResized(sync)
      .then((stop) => (gone ? stop() : (off = stop)))
      .catch(() => {});
    return () => {
      gone = true;
      off?.();
    };
  });
</script>

<div class="window-controls">
  <button type="button" aria-label="最小化" {@attach tooltip('最小化')} onclick={() => void minimizeWindow()}><Minus size={14} /></button>
  <button type="button" aria-label={maximized ? '元のサイズに戻す' : '最大化'} {@attach tooltip(maximized ? '元のサイズに戻す' : '最大化')} onclick={() => void toggleMaximizeWindow()}>
    {#if maximized}<Copy size={12} />{:else}<Square size={12} />{/if}
  </button>
  <button class="window-close" type="button" aria-label="閉じる" {@attach tooltip('閉じる')} onclick={() => void quitWindow()}><X size={15} /></button>
</div>

<style>
  .window-controls {
    display: flex;
    align-self: stretch;
    flex: none;
    /* 親の右の余白を打ち消して、ウィンドウの右端に付ける */
    margin-right: calc(-1 * var(--space-3));
  }
  button {
    display: grid;
    place-items: center;
    width: 32px;
    border: none;
    background: transparent;
    color: var(--text-muted);
  }
  button:hover {
    background: var(--accent-soft);
    color: var(--text);
  }
  .window-close:hover {
    /* OS の「閉じる」に近い赤（テーマに依らず固定） */
    background: oklch(0.6 0.2 25);
    color: white;
  }
</style>
