<script lang="ts" module>
  export type NavEntry = {
    key: string;
    label: string;
    title?: string;
    current: boolean;
    /** つながらなかった理由（あれば、印を出す） */
    broken?: string | null;
    open: () => void;
    openTab: () => void;
    openTabStay?: () => void;
    openWindow?: () => void;
    /** プロパティ（ドライブだけ） */
    properties?: () => void;
    /** ジャンプで見つけたファイル。開く操作では、親で選ぶ。 */
    file?: true;
    /** ブックマークから外す（ブックマークだけ） */
    remove?: () => void;
    edit?: () => void;
    /** 見た目のルールが決めた、アイコン・色・不透明度（ブックマークだけ。一覧のフォルダと同じ見た目） */
    look?: EntryStyle | null;
  };
</script>

<script lang="ts">
  import Plus from '@lucide/svelte/icons/plus';
  import Search from '@lucide/svelte/icons/search';
  import ArrowUpDown from '@lucide/svelte/icons/arrow-up-down';
  import Info from '@lucide/svelte/icons/info';
  import Pencil from '@lucide/svelte/icons/pencil';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Trash from '@lucide/svelte/icons/trash-2';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import { isAndroid } from '@3pino/app-kit-web/core/platform';
  import { menuHaptic } from '../lib/haptics.svelte';
  import Icon from '@3pino/ui-kit-web/Icon.svelte';
  import Menu from '@3pino/ui-kit-web/Menu.svelte';
  import MenuItem from '@3pino/ui-kit-web/MenuItem.svelte';
  import { dropHint, EXPLORER_DRAG_DIR_TYPE, EXPLORER_DRAG_TYPE, explorerDragItems, type EntryStyle } from '@3pino/explorer-kit';


  let {
    bookmarks,
    drives,
    trash,
    canWindow,
    canAddBookmark,
    onaddbookmark,
    onaddnetwork,
    ondropdirs,
    onmovebookmark,
    onmoveinto,
    onjump,
  }: {
    bookmarks: NavEntry[];
    drives: NavEntry[];
    /** OS のゴミ箱の行（デスクトップだけ。欄の末尾に出す） */
    trash?: NavEntry;
    /** 新しいウィンドウで開けるか（デスクトップだけ） */
    canWindow: boolean;
    /** 「いま見ているフォルダ」を足せるか（設定を見ているとき・すでにあるときは足せない） */
    canAddBookmark: boolean;
    onaddbookmark: () => void;
    onaddnetwork: () => void;
    ondropdirs: (paths: string[]) => void;
    onmovebookmark: (key: string, toIndex: number) => void;
    onmoveinto: (key: string, op: 'move' | 'copy') => void;
    /** 「ジャンプ」を開く行（Android。デスクトップはホットキーで開く） */
    onjump?: () => void;
  } = $props();

  let menu = $state.raw<{ entry: NavEntry; x: number; y: number } | null>(null);
  let addDropping = $state(false);
  /** フォルダをドラッグして、左の欄（場所の欄）の上に来ている（「追加」の空きは、このときだけ出す） */
  let dirOverNav = $state(false);
  /**
   * ドラッグ中の位置は dragover だけで決める。WebKitGTK は dragleave の relatedTarget を入れず、dragover も止まっていると 0.5 秒ほどごとにしか来ない。
   * dragleave で消すと、「追加」の空きが落とす瞬間に無くなる。dragover が 1 秒来なければ消す
   */
  let overTimer: ReturnType<typeof setTimeout> | undefined;
  function windowDragOver(ev: DragEvent): void {
    const target = ev.target instanceof Element ? ev.target : null;
    dirOverNav = isDirDrag(ev) && !!target?.closest('.places');
    addDropping = dirOverNav && !!target?.closest('.places-add-slot');
    clearTimeout(overTimer);
    if (dirOverNav) overTimer = setTimeout(windowDragEnd, 1000);
  }
  function windowDragEnd(): void {
    clearTimeout(overTimer);
    dirOverNav = false;
    addDropping = false;
  }
  let moveInto = $state<string | null>(null);

  // ---- ブックマークの並べ替え（ドラッグ・メニューの「上へ」「下へ」）。タブと同じく、他の行がずれて空き、落とすと滑って収まる ----
  /** ドラッグしているブックマークの番号 */
  let dragging = $state<number | null>(null);
  let over = $state<number | null>(null);
  let dragShift = $state(0);
  /** ドラッグを始めた直後は、元の行を消さない（ブラウザがドラッグの絵を取るまで） */
  let dragHidden = $state(false);
  /** 落とした直後（並びを入れ替えるまで）は、ずれの動き（transition）を止める */
  let settling = $state(false);
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let listEl: HTMLElement | undefined = $state();
  const BOOKMARK_DRAG = 'application/x-fixplor-bookmark';

  const indexOf = (key: string): number => bookmarks.findIndex((b) => b.key === key);
  const isBookmarkDrag = (ev: DragEvent): boolean => !!ev.dataTransfer?.types.includes(BOOKMARK_DRAG);
  const isItemDrag = (ev: DragEvent): boolean => !isBookmarkDrag(ev) && !!ev.dataTransfer?.types.includes(EXPLORER_DRAG_TYPE);

  /**
   * ポインターの y が、何番目の行の「席」の上か。席は、ずらす前の（レイアウトの）位置で決める。
   * 見た目の位置（ずらしたあと）で決めると、ずれた行が指の下に来て、行き来してしまう
   */
  function slotAt(clientY: number, fallback: number): number {
    const el = listEl;
    const rows = [...(el?.querySelectorAll<HTMLElement>('[data-row-key]') ?? [])];
    // 高さが測れない（画面が無い環境）ときは、指の下の行
    if (!el || rows.length === 0 || rows.every((r) => r.offsetHeight === 0)) return fallback;
    const top = el.getBoundingClientRect().top;
    for (let k = 0; k < rows.length; k++) {
      if (clientY < top + rows[k].offsetTop + rows[k].offsetHeight) return k;
    }
    return rows.length - 1;
  }
  function shiftOf(k: number): number {
    if (dragging === null || over === null || dragging === over) return 0;
    if (dragging < over && k > dragging && k <= over) return -dragShift;
    if (dragging > over && k >= over && k < dragging) return dragShift;
    return 0;
  }

  function bookmarkDragStart(ev: DragEvent, e: NavEntry): void {
    if (!ev.dataTransfer) return;
    dragging = indexOf(e.key);
    dragShift = (ev.currentTarget as HTMLElement).getBoundingClientRect().height;
    // ブラウザがドラッグの絵を取るのは、この処理のあと。先に消すと、絵も消えるので、少し待つ
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (dragging !== null) dragHidden = true;
    }, 0);
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData(BOOKMARK_DRAG, e.key);
  }
  function bookmarkDragOver(ev: DragEvent, e: NavEntry): void {
    if (isBookmarkDrag(ev)) {
      if (dragging === null) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
      over = slotAt(ev.clientY, indexOf(e.key));
    } else if (isItemDrag(ev)) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = ev.ctrlKey ? 'copy' : 'move';
      moveInto = e.key;
      dropHint.showMove(ev, e.label);
    }
  }
  function listDragOver(ev: DragEvent): void {
    if (!isBookmarkDrag(ev) || dragging === null) return;
    ev.preventDefault();
    over = slotAt(ev.clientY, over ?? dragging);
  }
  function bookmarkDragLeave(e: NavEntry): void {
    if (moveInto === e.key) moveInto = null;
    dropHint.hide();
  }
  function bookmarkDrop(ev: DragEvent, e: NavEntry): void {
    if (isBookmarkDrag(ev)) {
      if (dragging === null) return;
      ev.preventDefault();
      ev.stopPropagation();
      commitDrop(slotAt(ev.clientY, indexOf(e.key)));
    } else if (isItemDrag(ev)) {
      ev.preventDefault();
      ev.stopPropagation();
      moveInto = null;
      onmoveinto(e.key, dropHint.copyOnDrop(ev) ? 'copy' : 'move');
    }
  }
  function listDrop(ev: DragEvent): void {
    if (!isBookmarkDrag(ev) || dragging === null) return;
    ev.preventDefault();
    commitDrop(over ?? dragging);
  }
  /** 落とす: ずれた見た目の位置から滑らせるため、いまの位置を記録してから、動きを止めて並べ替える */
  function commitDrop(to: number): void {
    const from = dragging;
    if (from === null || from === to) {
      bookmarkDragEnd();
      return;
    }
    const key = bookmarks[from]?.key;
    settling = true;
    droppedFrom = rowTops();
    bookmarkDragEnd();
    if (key !== undefined) onmovebookmark(key, to);
  }
  function bookmarkDragEnd(): void {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = null;
    dragging = null;
    over = null;
    dragHidden = false;
  }

  // ---- 並びが変わったときの動き（FLIP: 変わる前の位置から、新しい位置へ滑らせる） ----
  const rowTops = (): Map<string, number> => {
    const m = new Map<string, number>();
    listEl?.querySelectorAll<HTMLElement>('[data-row-key]').forEach((el) => m.set(el.dataset.rowKey ?? '', el.getBoundingClientRect().top));
    return m;
  };
  const orderKey = (): string => bookmarks.map((b) => b.key).join(',');
  let before = new Map<string, number>();
  let droppedFrom: Map<string, number> | null = null;
  $effect.pre(() => {
    void orderKey();
    before = droppedFrom ?? rowTops();
    droppedFrom = null;
  });
  $effect(() => {
    void orderKey();
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced) {
      listEl?.querySelectorAll<HTMLElement>('[data-row-key]').forEach((el) => {
        const old = before.get(el.dataset.rowKey ?? '');
        if (old === undefined || typeof el.animate !== 'function') return;
        const dy = old - el.getBoundingClientRect().top;
        if (Math.abs(dy) < 1) return;
        el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], { duration: 180, easing: 'ease-out' });
      });
    }
    settling = false;
  });

  /** メニューから（メニューを閉じると項目が消えるので、key を先に受け取っておく） */
  function moveFromMenu(key: string, step: -1 | 1): void {
    menu = null;
    moveBy(key, step);
  }
  function moveBy(key: string, step: -1 | 1): void {
    const to = indexOf(key) + step;
    if (to >= 0 && to < bookmarks.length) onmovebookmark(key, to);
  }
  /** Android は、長押しがドラッグの開始になってしまうので、ふだんはドラッグしない。並び替えモードのあいだだけポインターでドラッグできる */
  const touchOnly = isAndroid();
  /** 並び替えモード（Android）。並び替えボタンを押すと入り、他のところを押すと終わる */
  let sortMode = $state(false);
  let touchDrag = $state<{ pointerId: number; index: number; startY: number; dy: number; moved: boolean } | null>(null);
  let suppressSortClick = false;
  function pointerDown(ev: PointerEvent): void {
    if (!sortMode) return;
    if (ev.target instanceof Element && ev.target.closest('.places-list, .places-sort')) return;
    sortMode = false;
  }
  function touchSortDown(ev: PointerEvent, k: number): void {
    if (!touchOnly || !sortMode) return;
    if (ev.button !== 0 && ev.pointerType === 'mouse') return;
    const rowEl = ev.currentTarget as HTMLElement;
    try {
      rowEl.setPointerCapture(ev.pointerId);
    } catch {
      // jsdom など未対応環境は無視
    }
    dragShift = rowEl.getBoundingClientRect().height;
    dragging = k;
    over = k;
    dragHidden = false;
    touchDrag = { pointerId: ev.pointerId, index: k, startY: ev.clientY, dy: 0, moved: false };
  }
  function touchSortMove(ev: PointerEvent): void {
    if (!touchDrag || touchDrag.pointerId !== ev.pointerId) return;
    const dy = ev.clientY - touchDrag.startY;
    const moved = touchDrag.moved || Math.abs(dy) > 4;
    touchDrag = { ...touchDrag, dy, moved };
    over = slotAt(ev.clientY, over ?? dragging ?? touchDrag.index);
  }
  function touchSortEnd(ev: PointerEvent): void {
    if (!touchDrag || touchDrag.pointerId !== ev.pointerId) return;
    const { moved } = touchDrag;
    const target = over ?? dragging;
    touchDrag = null;
    if (moved) {
      suppressSortClick = true;
      setTimeout(() => {
        suppressSortClick = false;
      }, 0);
      if (target !== null) commitDrop(target);
      else bookmarkDragEnd();
    } else {
      bookmarkDragEnd();
    }
  }
  function openMenu(ev: MouseEvent, entry: NavEntry): void {
    ev.preventDefault();
    if (touchOnly && sortMode) return;
    menuHaptic();
    menu = { entry, x: ev.clientX, y: ev.clientY };
  }
  function pick(run: () => void): void {
    menu = null;
    run();
  }
  /** 中クリック・Ctrl+クリック: ブラウザのリンクと同じく、新しいタブで開いて、いまのタブに残る */
  const openStay = (e: NavEntry): void => (e.openTabStay ?? e.openTab)();

  const isDirDrag = (ev: DragEvent): boolean => !!ev.dataTransfer?.types.includes(EXPLORER_DRAG_TYPE) && !!ev.dataTransfer.types.includes(EXPLORER_DRAG_DIR_TYPE);
  function addOver(ev: DragEvent): void {
    if (!isDirDrag(ev)) return;
    ev.preventDefault();
    // ドラッグ元の effectAllowed は copyMove。許されない効果（link）を答えると、ブラウザは落とせないものとして断る
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
    addDropping = true;
    dropHint.show(ev, 'ブックマークに追加');
  }
  function addLeave(ev: DragEvent): void {
    if (ev.relatedTarget instanceof Node && (ev.currentTarget as HTMLElement).contains(ev.relatedTarget)) return;
    dropHint.hide();
  }
  function addDrop(ev: DragEvent): void {
    if (!isDirDrag(ev)) return;
    ev.preventDefault();
    windowDragEnd();
    const dirs = (explorerDragItems() ?? []).filter((i) => i.kind === 'dir').map((i) => i.path);
    if (dirs.length > 0) ondropdirs(dirs);
  }
</script>

<svelte:window onpointerdown={pointerDown} ondragover={windowDragOver} ondragend={windowDragEnd} ondrop={windowDragEnd} />

{#snippet row(e: NavEntry, sortable = false, k = -1)}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="place-row"
    class:place-row-dragging={sortable && dragging === k && dragHidden}
    class:place-row-sorting={sortable && touchOnly && sortMode}
    class:place-row-touch-drag={sortable && touchDrag?.index === k}
    class:place-row-drop={sortable && moveInto === e.key}
    data-row-key={sortable ? e.key : undefined}
    style:transform={sortable
      ? touchDrag?.index === k
        ? `translateY(${touchDrag.dy}px) scale(1.02)`
        : shiftOf(k) !== 0
          ? `translateY(${shiftOf(k)}px)`
          : undefined
      : undefined}
    draggable={sortable && !touchOnly}
    ondragstart={sortable && !touchOnly ? (ev) => bookmarkDragStart(ev, e) : undefined}
    ondragover={sortable ? (ev) => bookmarkDragOver(ev, e) : undefined}
    ondragleave={sortable ? () => bookmarkDragLeave(e) : undefined}
    ondrop={sortable ? (ev) => bookmarkDrop(ev, e) : undefined}
    ondragend={sortable ? bookmarkDragEnd : undefined}
    onpointerdown={sortable ? (ev) => touchSortDown(ev, k) : undefined}
    onpointermove={sortable ? touchSortMove : undefined}
    onpointerup={sortable ? touchSortEnd : undefined}
    onpointercancel={sortable ? touchSortEnd : undefined}
  >
    <button
      class="menu-item place-open"
      type="button"
      data-bookmark={sortable ? e.key : undefined}
      data-spring
      aria-current={e.current ? 'page' : undefined}
      title={e.broken ? `接続できません: ${e.broken}` : e.title}
      onclick={(ev) => {
        if (suppressSortClick) {
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }
        sortMode = false;
        if (ev.ctrlKey || ev.metaKey) openStay(e);
        else e.open();
      }}
      onmousedown={(ev) => {
        // 中ボタンを押しても、欄の自動スクロール（Windows）にしない
        if (ev.button === 1) ev.preventDefault();
      }}
      onauxclick={(ev) => {
        if (ev.button !== 1) return;
        ev.preventDefault();
        openStay(e);
      }}
      oncontextmenu={(ev) => openMenu(ev, e)}
    >
      <!-- アイコン: 見た目のルール・ドライブの種別が決めたもの（無ければ folder） -->
      <span class="place-icon" style:color={e.look?.color} style:opacity={e.look?.opacity} aria-hidden="true"><Icon icon={e.look?.icon && 'iconName' in e.look.icon ? e.look.icon.iconName : 'folder'} size={16} /></span><span class="place-label" style:opacity={sortable ? e.look?.opacity : undefined}>{e.label}</span>{#if e.broken}<span class="place-broken" role="img" aria-label="接続できません">!</span>{/if}
    </button>
    {#if e.edit}
      <IconButton label={`「${e.label}」を編集`} title="編集" onclick={e.edit}><Pencil size={14} /></IconButton>
    {/if}
  </div>
{/snippet}

{#if onjump}
  <div class="place-row places-jump">
    <button class="menu-item place-open" type="button" onclick={onjump}><span class="place-icon" aria-hidden="true"><Search size={16} /></span><span class="place-label">ジャンプ</span></button>
  </div>
{/if}

<section class="places-section" aria-label="ブックマーク">
  <div class="places-head places-head-first">
    <span class="places-title">ブックマーク</span>
    {#if touchOnly}
      <IconButton class={sortMode ? 'places-sort places-sort-on' : 'places-sort'} label="ブックマークを並び替え" title={sortMode ? '並び替えを終える' : '並び替え'} iconSize={14} onclick={() => (sortMode = !sortMode)}><ArrowUpDown size={14} /></IconButton>
    {/if}
    <IconButton class="places-add" label="いま開いているフォルダをブックマークに追加" title={canAddBookmark ? 'ブックマークに追加' : '追加済み'} iconSize={14} disabled={!canAddBookmark} onclick={onaddbookmark}><Plus size={14} /></IconButton>
  </div>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="places-list" class:places-list-settling={settling} bind:this={listEl} ondragover={listDragOver} ondrop={listDrop}>
    {#each bookmarks as e, k (e.key)}
      {@render row(e, true, k)}
    {/each}
  </div>
  <!-- 末尾の空き: フォルダをドラッグして左の欄の上に持ってきたときだけ出る。ここへ落とすと、ブックマークに足せる -->
  {#if dirOverNav || addDropping}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="places-add-slot" class:places-add-slot-drop={addDropping} ondragover={addOver} ondragleave={addLeave} ondrop={addDrop}>
      <Plus size={14} />
      <span class="muted">追加</span>
    </div>
  {/if}
</section>

<section class="places-section" aria-label="ドライブ">
  <div class="places-head">
    <span class="places-title">ドライブ</span>
    <IconButton class="places-add" label="ネットワークの場所を追加" title="ネットワークの場所を追加" iconSize={14} onclick={onaddnetwork}><Plus size={14} /></IconButton>
  </div>
  {#each drives as e (e.key)}
    {@render row(e)}
  {/each}
</section>

{#if trash}
  <section class="places-section places-trash" aria-label="ゴミ箱">
    {@render row(trash)}
  </section>
{/if}

{#if menu}
  {@const entry = menu.entry}
  <div class="places-menu-anchor" style:left="{menu.x}px" style:top="{menu.y}px">
    <Menu class="places-menu" label="場所の操作" onclose={() => (menu = null)}>
      <MenuItem icon={Plus} onclick={() => pick(entry.openTab)}>新しいタブで開く</MenuItem>
      {#if entry.properties}
        <MenuItem icon={Info} onclick={() => pick(entry.properties!)}>プロパティ</MenuItem>
      {/if}
      {#if canWindow && entry.openWindow}
        <MenuItem icon={ExternalLink} onclick={() => pick(entry.openWindow!)}>新しいウィンドウで開く</MenuItem>
      {/if}
      {#if entry.edit}
        <MenuItem icon={Pencil} onclick={() => pick(entry.edit!)}>編集</MenuItem>
      {/if}
      {#if entry.remove}
        <MenuItem icon={ArrowUp} disabled={indexOf(entry.key) <= 0} onclick={() => moveFromMenu(entry.key, -1)}>上へ移動</MenuItem>
        <MenuItem icon={ArrowDown} disabled={indexOf(entry.key) < 0 || indexOf(entry.key) >= bookmarks.length - 1} onclick={() => moveFromMenu(entry.key, 1)}>下へ移動</MenuItem>
        <MenuItem icon={Trash} danger onclick={() => pick(entry.remove!)}>ブックマークから削除</MenuItem>
      {/if}
    </Menu>
  </div>
{/if}

<style>
  .places-section {
    display: flex;
    flex-direction: column;
    flex: none;
    border-radius: var(--radius-sm);
  }
  .places-jump {
    flex: none;
  }
  .places-trash {
    margin-top: var(--space-4);
  }
  .places-list {
    position: relative;
  }
  .places-list .place-row {
    transition: transform 0.15s ease;
  }
  .places-list-settling .place-row {
    transition: none;
  }
  .place-row-dragging {
    opacity: 0;
  }
  .place-row-sorting {
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }
  .places-list .place-row.place-row-touch-drag {
    transition: none;
    position: relative;
    z-index: 2;
    opacity: 0.94;
    background: var(--surface, var(--bg));
    border-radius: var(--radius-sm);
    box-shadow: 0 4px 12px rgb(0 0 0 / 0.25);
  }
  .place-row-drop {
    outline: 1px dashed var(--accent);
    background: var(--accent-soft);
  }
  /* 末尾の「追加」の空き（フォルダを落として足せることを示す） */
  .places-add-slot {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin: var(--space-1) var(--space-2) 0;
    padding: var(--space-1) var(--space-2);
    min-height: 26px;
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
    color: var(--text-muted);
    font-size: var(--fs-sm, 0.85em);
  }
  .places-add-slot-drop {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
  }
  .places-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: var(--space-4);
    padding-inline: var(--space-2);
  }
  .places-head-first {
    margin-top: 0;
  }
  .places-title {
    color: var(--text-muted);
    font-size: var(--fs-sm, 0.85em);
  }
  /* 追加のボタンは小さく（押す範囲は、見出しの高さに収める） */
  .places-head :global(.places-add),
  .places-head :global(.places-sort) {
    width: 22px;
    height: 22px;
    padding: 0;
  }
  /* 並び替えボタンは追加のすぐ左。モード中は色を付ける */
  .places-head :global(.places-sort) {
    margin-left: auto;
    margin-right: var(--space-1);
  }
  .places-head :global(.places-sort-on) {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .places-section :global(.menu-item) {
    width: 100%;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-3);
    font-size: var(--fs-base);
  }
  .places-section :global(.menu-item[aria-current='page']) {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .place-row {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }
  .place-row :global(.place-open) {
    flex: 1;
    min-width: 0;
    text-align: left;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .place-icon {
    flex: none;
    display: inline-flex;
    vertical-align: middle;
    margin-right: var(--space-3);
  }
  .place-label {
    vertical-align: middle;
  }
  .place-broken {
    margin-left: var(--space-2);
    color: var(--danger);
    font-weight: bold;
  }
  .places-menu-anchor {
    position: fixed;
    z-index: var(--z-menu, 50);
  }
  /* .menu は位置を持たない。position が無いと z-index が効かず、外側を押したら閉じる幕（fixed）が、メニューを覆ってしまう */
  .places-menu-anchor :global(.places-menu) {
    position: absolute;
    top: 0;
    left: 0;
    width: max-content;
  }
</style>
