<script lang="ts">
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import Info from '@lucide/svelte/icons/info';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Utf8RenameLabel from './Utf8RenameLabel.svelte';
  import { entryLabel } from './trashFolder';
  import type { Entry } from './types';
  import type { Explorer } from './explorer';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import Menu from '@3pino/ui-kit-web/Menu.svelte';
  import MenuItem from '@3pino/ui-kit-web/MenuItem.svelte';
  import FileProperties from './FileProperties.svelte';

  // 項目の「…」: プロパティと、UTF-8 でない名前の項目だけに出す「UTF-8 の名前に変更」。他の名前の変更は一覧の名前を押して行い、
  // コピー・切り取り・削除は選択（長押し）して上端のバーから行う
  let {
    explorer,
    entry,
    entries,
    placement = 'overlay',
    utf8Name = null,
    onutf8,
  }: {
    explorer: Explorer;
    entry: Entry;
    /** 選んだ項目の 1 つなら、その全部（プロパティはまとめて見る） */
    entries?: Entry[];
    placement?: 'overlay' | 'inline';
    /** UTF-8 の名前に変えるときの名前（出さないなら null） */
    utf8Name?: string | null;
    onutf8?: (name: string) => void;
  } = $props();

  /** 開いたときに見る項目（開いたあとに選択が変わっても、そのまま） */
  let shown = $state.raw<Entry[] | undefined>(undefined);

  const name = $derived(entryLabel(entry));
  let open = $state(false);
  let showProperties = $state(false);

  function openProperties() {
    open = false;
    shown = entries;
    showProperties = true;
  }
</script>

<span class="explorer-entry-actions" class:explorer-entry-actions-inline={placement === 'inline'} class:explorer-entry-actions-open={open}>
  <IconButton
    class="explorer-entry-menu-button"
    label="{name} の操作"
    icon={Ellipsis}
    iconSize={16}
    active={open}
    onclick={() => (open = !open)}
  />
  {#if open}
    <Menu class="explorer-entry-menu" label="項目の操作" onclose={() => (open = false)}>
      {#if utf8Name !== null}
        {@const to = utf8Name}
        <MenuItem class="explorer-entry-menu-item" icon={Pencil} onclick={() => { open = false; onutf8?.(to); }}><Utf8RenameLabel name={to} /></MenuItem>
      {/if}
      <MenuItem class="explorer-entry-menu-item" icon={Info} onclick={openProperties}>プロパティ</MenuItem>
    </Menu>
  {/if}
</span>

{#if showProperties}
  <FileProperties {explorer} entry={shown?.[0] ?? entry} entries={shown} onclose={() => (showProperties = false)} />
{/if}

<style>
  .explorer-entry-actions {
    position: absolute;
    top: var(--space-2);
    right: var(--space-2);
  }
  .explorer-entry-actions-inline {
    position: relative;
    top: auto;
    right: auto;
    display: inline-flex;
    flex: none;
    vertical-align: middle;
  }
  /* 開いている間は、この箱ごとメニューの高さに上げる。箱が重なりの層を作るとき（詳細の右端に固定する sticky）、
     メニューはその層から出られず、後ろの行の「…」に覆われるため */
  .explorer-entry-actions-open {
    z-index: var(--z-menu);
  }
  /* z-index は指定しない（.menu の --z-menu。下げると外側の幕に覆われて項目が押せない） */
  .explorer-entry-actions > :global(.explorer-entry-menu) {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
  }
</style>
