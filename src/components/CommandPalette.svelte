<script lang="ts">
  import Modal from '@3pino/ui-kit-web/Modal.svelte';
  import SuggestList from '@3pino/ui-kit-web/SuggestList.svelte';
  import TextInput from '@3pino/ui-kit-web/TextInput.svelte';
  import { formatHotkey } from '@3pino/app-kit-web/core/hotkeys';
  import { hotkeys } from '../lib/hotkeys.svelte';

  export type PaletteAction = {
    id: string;
    name: string;
    group: string;
    keys: readonly string[];
    run: () => void;
  };

  let {
    actions,
    onclose,
  }: {
    actions: readonly PaletteAction[];
    onclose: () => void;
  } = $props();

  let query = $state('');
  let index = $state(0);
  let list: { keydown(e: KeyboardEvent): boolean } | undefined = $state();

  const words = $derived(query.trim().toLowerCase().split(/\s+/).filter(Boolean));
  const hits = $derived.by(() => {
    if (words.length === 0) return [...actions];
    return actions.filter((a) => {
      const hay = `${a.group} ${a.name} ${a.id} ${a.keys.map(formatHotkey).join(' ')}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  });

  let listEl: HTMLElement | undefined = $state();

  $effect(() => {
    void hits.length;
    if (index >= hits.length) index = 0;
  });

  // キーで選んだ候補が見える位置まで、一覧をスクロールする
  $effect(() => {
    void index;
    void hits;
    queueMicrotask(() => listEl?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' }));
  });

  function pick(a: PaletteAction): void {
    onclose();
    queueMicrotask(() => a.run());
  }

  function onKey(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      onclose();
      return;
    }
    if (ev.key === 'Enter' && !ev.isComposing && hits.length > 0) {
      ev.preventDefault();
      pick(hits[Math.max(0, Math.min(index, hits.length - 1))]);
      return;
    }
    list?.keydown(ev);
  }
</script>

<Modal title="コマンドパレット" {onclose} width={540}>
  <TextInput bind:value={query} placeholder="操作・グループ・キー名で絞り込み…" aria-label="コマンドパレット" autocomplete="off" spellcheck={false} onkeydown={onKey} />
  {#if hits.length > 0}
    <div bind:this={listEl}>
      <SuggestList bind:this={list} items={hits} bind:index label="コマンド一覧" key={(a) => a.id} class="command-palette-list" onpick={(a) => pick(a)} {onclose}>
        {#snippet item(a)}
          <div class="command-palette-row">
            <div class="command-palette-main">
              <span class="command-palette-group">{a.group}</span>
              <span class="command-palette-name">{a.name}</span>
            </div>
            {#if a.keys.length > 0}
              <div class="command-palette-keys">
                {#each a.keys.slice(0, 2) as k (k)}
                  <kbd class="kbd">{formatHotkey(k)}</kbd>
                {/each}
              </div>
            {/if}
          </div>
        {/snippet}
      </SuggestList>
    </div>
  {:else}
    <p class="muted command-palette-none">一致するコマンドがありません</p>
  {/if}
  <p class="muted command-palette-hint">
    開く {#each hotkeys.keys('app.commandPalette') as k (k)}<kbd class="kbd">{formatHotkey(k)}</kbd>{' '}{/each}
    ・ <kbd class="kbd">↑↓</kbd> 選択 ・ <kbd class="kbd">Enter</kbd> 実行
  </p>
</Modal>

<style>
  :global(.command-palette-list) {
    position: static;
    max-height: 55vh;
    overflow-y: auto;
    margin-top: var(--space-3);
  }
  .command-palette-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    width: 100%;
  }
  .command-palette-main {
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
    min-width: 0;
  }
  .command-palette-group {
    font-size: var(--fs-xs, 0.78em);
    color: var(--text-muted);
    flex: none;
  }
  .command-palette-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .command-palette-keys {
    display: flex;
    gap: var(--space-1);
    flex: none;
  }
  .command-palette-none,
  .command-palette-hint {
    margin: var(--space-3) 0 0;
    font-size: var(--fs-sm);
  }
</style>
