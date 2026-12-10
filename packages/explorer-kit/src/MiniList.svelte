<script lang="ts">
  import EntryGlyph from './EntryGlyph.svelte';
  import { entryLabel } from './trashFolder';
  import type { Explorer } from './explorer';
  import type { Entry, EntryStyle } from './types';
  import { dropHint, dropName } from './stores/dropHint.svelte';
  import { EXPLORER_DRAG_TYPE, explorerDragItems } from './ops';

  // 横のビュー（親フォルダ・プレビュー）の、フォルダの中身の小さな一覧。見た目と、一覧からのドラッグの受け方は、どちらも同じ。
  //   項目を押すと onpress。current の項目は、選んでいるときと同じ背景にする。
  //   一覧（メインのビュー）からドラッグしてきた項目を、フォルダの行へ落とすとその中へ、行の無いところへ落とすと dropAll へ移す（Ctrl でコピー）
  let {
    explorer,
    entries,
    current = null,
    dropAll = null,
    label,
    entryStyle,
    onpress,
  }: {
    explorer: Explorer;
    entries: readonly Entry[];
    current?: string | null;
    /** 行の無いところへ落としたときの先（このフォルダ）。落とせないなら null */
    dropAll?: string | null;
    label: string;
    entryStyle?: (e: Entry) => EntryStyle | null;
    onpress: (e: Entry) => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  const { host } = explorer;

  /** 落とす先のパス。落とすところでなければ null */
  let dropTarget = $state<string | null>(null);
  function canDrop(ev: DragEvent, dest: string): boolean {
    if (!ev.dataTransfer?.types.includes(EXPLORER_DRAG_TYPE)) return false;
    const items = explorerDragItems();
    if (!items || !explorer.dropDragged) return false;
    return !items.some((i) => i.path === dest || (i.kind === 'dir' && dest.startsWith(i.path + '/')));
  }
  function dragOver(ev: DragEvent, dest: string): void {
    if (!canDrop(ev, dest)) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer!.dropEffect = ev.ctrlKey ? 'copy' : 'move';
    dropTarget = dest;
    dropHint.showMove(ev, dropName(dest, explorer.labels.root));
  }
  function dragLeave(dest: string): void {
    if (dropTarget === dest) dropTarget = null;
    dropHint.hide();
  }
  function drop(ev: DragEvent, dest: string): void {
    dropTarget = null;
    if (!canDrop(ev, dest)) return;
    ev.preventDefault();
    ev.stopPropagation();
    void explorer.dropDragged?.(dest, dropHint.copyOnDrop(ev) ? 'copy' : 'move');
  }

  const glyphKind = (e: Entry): string => (e.iconKind === 'dir' || e.kind === 'dir' ? 'enter' : host.isImage(e.name, e.mime) ? 'image' : 'file');
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="mini-list"
  class:mini-drop-all={dropAll !== null && dropTarget === dropAll}
  ondragover={(ev) => dropAll !== null && dragOver(ev, dropAll)}
  ondragleave={() => dropAll !== null && dragLeave(dropAll)}
  ondrop={(ev) => dropAll !== null && drop(ev, dropAll)}
>
  <ul class="mini-items" aria-label={label}>
    {#each entries as e (e.path)}
      {@const look = entryStyle?.(e) ?? null}
      {@const isDir = e.kind === 'dir'}
      <li
        class="mini-item"
        style:--entry-color={look?.color}
        style:opacity={look?.opacity}
        ondragover={(ev) => (e.path === current ? ev.stopPropagation() : isDir && dragOver(ev, e.path))}
        ondragleave={() => isDir && dragLeave(e.path)}
        ondrop={(ev) => (e.path === current ? ev.stopPropagation() : isDir && drop(ev, e.path))}
      >
        <button type="button" class="mini-row" class:mini-drop={dropTarget === e.path} class:mini-current={e.path === current} aria-current={e.path === current ? 'true' : undefined} title={e.name} onclick={() => onpress(e)}>
          <span class="mini-icon"><EntryGlyph {look} kind={glyphKind(e)} size={16} /></span>
          <span class="mini-name">{entryLabel(e)}</span>
        </button>
      </li>
    {/each}
  </ul>
</div>

<style>
  .mini-list {
    flex: 1;
    min-height: 100%;
    box-sizing: border-box;
  }
  .mini-items {
    margin: 0;
    padding: var(--space-2);
    list-style: none;
  }
  .mini-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    width: 100%;
    padding: var(--space-1) var(--space-3);
    border: none;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text);
    font: inherit;
    text-align: left;
  }
  .mini-row:hover {
    background: var(--surface-2, color-mix(in oklch, var(--text) 8%, var(--bg)));
  }
  .mini-drop,
  .mini-drop:hover {
    background: color-mix(in oklch, var(--accent) 28%, var(--bg));
    outline: 1px solid var(--accent);
  }
  .mini-drop-all {
    outline: 1px dashed var(--accent);
    outline-offset: -2px;
  }
  .mini-current,
  .mini-current:hover {
    background: color-mix(in oklch, var(--accent) 18%, var(--bg));
  }
  .mini-icon {
    flex: none;
    display: inline-flex;
    color: var(--entry-color, var(--text-muted));
  }
  .mini-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--entry-color, inherit);
  }
</style>
