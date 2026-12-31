<script lang="ts">
  import AppGlyph from './AppGlyph.svelte';
  import { shownName } from './names';
  import { entryLabel } from './trashFolder';
  import type { Explorer } from './explorer';
  import type { Entry, EntryStyle } from './types';
  import { dropHint, dropName } from './stores/dropHint.svelte';
  import { explorerDragItems, explorerDropEffect, isExplorerDrag } from './ops';
  import { parentOf } from './path';

  // 横のビュー（親フォルダ・プレビュー）の、フォルダの中身の小さな一覧。見た目と、一覧からのドラッグの受け方は、どちらも同じ。
  //   項目を押すと onpress。current の項目は、選んでいるときと同じ背景にする。
  //   一覧（メインのビュー）からドラッグしてきた項目を、フォルダの行へ落とすとその中へ、行の無いところへ落とすと dropAll へ移す（Ctrl でコピー）
  let {
    explorer,
    entries,
    current = null,
    dropAll = null,
    listKey = '',
    label,
    entryStyle,
    onpress,
  }: {
    explorer: Explorer;
    entries: readonly Entry[];
    current?: string | null;
    /** 行の無いところへ落としたときの先（このフォルダ）。落とせないなら null */
    dropAll?: string | null;
    /** 同じフォルダ内での増減かを判定するキー（フォルダ移動時はアニメーションさせない） */
    listKey?: string;
    label: string;
    entryStyle?: (e: Entry) => EntryStyle | null;
    onpress: (e: Entry) => void;
  } = $props();

  // ---- 項目の増減アニメーション（一覧と同じ 180ms） ----
  let prevListKey = '';
  let animateList = false;
  $effect.pre(() => {
    void entries;
    const k = listKey;
    animateList = k !== '' && k === prevListKey;
    prevListKey = k;
  });
  const LIST_ANIM_MS = 180;
  function itemAnim(node: Element): { duration: number; css?: (t: number) => string } {
    const el = node as HTMLElement;
    if (!animateList || typeof el.animate !== 'function' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return { duration: 0 };
    const h = el.offsetHeight;
    return {
      duration: LIST_ANIM_MS,
      css: (t) => `opacity: ${Math.max(0, t * 2 - 1)}; height: ${Math.min(1, t * 2) * h}px; overflow: hidden;`,
    };
  }

  // svelte-ignore state_referenced_locally
  const { host } = explorer;

  /** 落とす先のパス。落とすところでなければ null */
  let dropTarget = $state<string | null>(null);
  function canDrop(ev: DragEvent, dest: string): boolean {
    if (!isExplorerDrag(ev.dataTransfer)) return false;
    const items = explorerDragItems();
    if (!items || !explorer.dropDragged) return false;
    return !items.some((i) => i.path === dest || (i.kind === 'dir' && dest.startsWith(i.path + '/'))) && items.some((i) => parentOf(i.path) !== dest);
  }
  function dragOver(ev: DragEvent, dest: string): void {
    if (!canDrop(ev, dest)) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer!.dropEffect = explorerDropEffect(ev);
    dropTarget = dest;
    dropHint.showMove(ev, dropName(dest, explorer.labels.root, (p) => explorer.api.displayPath?.(p) ?? null));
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
        transition:itemAnim
        ondragover={(ev) => (e.path === current ? ev.stopPropagation() : isDir && dragOver(ev, e.path))}
        ondragleave={() => isDir && dragLeave(e.path)}
        ondrop={(ev) => (e.path === current ? ev.stopPropagation() : isDir && drop(ev, e.path))}
      >
        <button type="button" class="mini-row" class:mini-drop={dropTarget === e.path} class:mini-current={e.path === current} aria-current={e.path === current ? 'true' : undefined} title={shownName(e.label ?? e.name)} onclick={() => onpress(e)}>
          <span class="mini-icon"><AppGlyph {explorer} entry={e} {look} kind={glyphKind(e)} size={16} /></span>
          <span class="mini-name">{shownName(entryLabel(e))}</span>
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
