<script lang="ts">
  import { untrack } from 'svelte';
  import Loader from '@3pino/ui-kit-web/Loader.svelte';
  import MiniList from './MiniList.svelte';
  import { kindLabel, sortEntries } from './listing';
  import { parentOf } from './path';
  import { scrollVertically } from './scrollVertical';
  import { watchDirSlide } from './slideAnim.svelte';
  import { displayEntry } from './trashFolder';
  import type { Explorer } from './explorer';
  import type { Entry, EntryStyle } from './types';
  import { needsLoad } from './types';

  // 親フォルダのビュー: いま開いているフォルダの「親フォルダ」の中身を、全部並べる（通常の一覧と同じ並び順）。
  // いま開いているフォルダは、選んでいるときと同じ背景にする。
  // 項目を押す（Enter）と、一覧（メインのビュー）がこの親フォルダを開いて、その項目を選んでフォーカスする。開くのは、一覧でする。
  // 一覧からドラッグしてきた項目は、フォルダの行へ落とすとその中へ、行の無いところへ落とすと親フォルダへ移す（MiniList）
  let { explorer, entryStyle }: { explorer: Explorer; entryStyle?: (e: Entry) => EntryStyle | null } = $props();

  // 一覧の部品と同じく、この部品の一生のあいだ、explorer は変わらない（別の置き場所は {#key} で作り直す）
  // svelte-ignore state_referenced_locally
  const { nav, index, host, view } = explorer;
  const dir = $derived(nav.dir);
  const parent = $derived(parentOf(dir));
  const atTop = $derived(dir === '');
  const listed = $derived(atTop ? undefined : index.state(parent));
  $effect(() => {
    if (atTop) return;
    if (needsLoad(index.state(parent))) untrack(() => index.ensure(parent));
  });

  const rows = $derived.by((): Entry[] => {
    if (listed?.kind !== 'ok') return [];
    const v = view.of(parent);
    return sortEntries([...listed.entries.values()].map(displayEntry), v.sortKey, v.sortOrder, (e) => kindLabel(e, host.isImage), explorer.foldersFirst(v.sortKey));
  });

  let el: HTMLElement | undefined = $state();
  $effect(() => {
    void rows;
    void dir;
    // 上下にだけ（横にもずれると、名前の左側が切れたままになる）
    const current = el?.querySelector<HTMLElement>('[aria-current="true"]');
    if (el && current) scrollVertically(el, current, 'nearest');
  });
  watchDirSlide({
    dir: () => dir,
    host: () => el,
    target: () => el?.querySelector<HTMLElement>('.mini-list') ?? null,
    ready: () => !atTop && listed?.kind === 'ok' && rows.length > 0,
    keepPending: () => !atTop,
  });

  /**
   * 一覧にこの項目を見せる: 親フォルダを開き、その項目を選んでカーソル（フォーカス）を置く。
   * 親フォルダは、いま開いているフォルダとは必ず違う（上へ上がることになる）
   */
  function press(e: Entry): void {
    explorer.revealRequest = e.path;
    nav.open(parent);
  }
</script>

<nav class="parent-view scroll" aria-label="親フォルダ" bind:this={el}>
  {#if listed?.kind === 'error'}
    <p class="parent-note muted">読み込めませんでした</p>
  {:else if listed?.kind === 'missing'}
    <p class="parent-note muted">フォルダが見つかりません</p>
  {:else if listed?.kind === 'loading'}
    <Loader center />
  {/if}
  <MiniList {explorer} entries={rows} current={dir} dropAll={atTop ? null : parent} listKey={parent} label="親フォルダ内の項目" {entryStyle} onpress={press} />
</nav>

<style>
  .parent-view {
    position: relative;
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
    overflow-x: hidden;
    font-size: var(--fs-sm, 0.9em);
  }
  .parent-note {
    margin: 0;
    padding: var(--space-2) var(--space-3);
  }
</style>
