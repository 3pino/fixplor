<script lang="ts" module>
  export type TypedSearch = { hits: NavEntry[]; complete?: () => Promise<NavEntry[]> };
  /** 探索が出した結果。hits は、いまの並びの全部（前の結果を置き換える）。done が偽の間は、まだ続きがある */
  export type SearchAnswer = { hits: NavEntry[]; note?: string; done?: boolean };
  /** 打つたびに呼ばれる非同期の探索。結果が出るたびに publish を呼ぶ。返す関数は、次の入力・閉じたときに呼ばれる中止 */
  export type Searcher = (query: { words: string[]; entries: NavEntry[]; dirsOnly: boolean }, publish: (answer: SearchAnswer) => void) => () => void;
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import Modal from '@3pino/ui-kit-web/Modal.svelte';
  import SuggestList from '@3pino/ui-kit-web/SuggestList.svelte';
  import TextInput from '@3pino/ui-kit-web/TextInput.svelte';
  import type { NavEntry } from './PlacesNav.svelte';
  import { matchesHotkey } from '@3pino/app-kit-web/core/hotkeys';
  import { hotkeys } from '../lib/hotkeys.svelte';
  import { jumpQuery, matchesJumpEntry } from '../lib/jump';

  let {
    entries,
    canWindow,
    onclose,
    title = 'ブックマークから検索',
    dirsOnlyTitle,
    none = 'ブックマークがありません',
    search,
    available,
    typedSearch,
  }: {
    entries: readonly NavEntry[];
    canWindow: boolean;
    onclose: () => void;
    title?: string;
    /** Title when toggled to folders-only mode via Tab (only used with `search`). */
    dirsOnlyTitle?: string;
    /** 候補が 1 つも無いときの案内 */
    none?: string;
    /** 絞り込み済みの候補と語を渡す。無ければ、渡された順に絞り込むだけ */
    search?: Searcher;
    /** 探索の結果から、もう使えない候補（置き場所の変更など）を除く */
    available?: (entry: NavEntry) => boolean;
    /** A recognized path expression takes precedence over the regular search. */
    typedSearch?: (text: string) => TypedSearch | null;
  } = $props();

  /** 表示を軽くする上限。絞り込めば、この外のものも出る */
  const MAX_HITS = 100;

  type How = 'here' | 'tab' | 'stay' | 'window';
  /** 文字を打つキーに割り当てたホットキーは、ここでは効かせない（検索欄にその文字を打てるようにする） */
  function isTextKey(text: string): boolean {
    const first = text.split(' ')[0];
    if (/(?:^|\+)(?:Ctrl|Alt|Meta|Mod)\+/.test(first)) return false;
    const last = first.endsWith('++') ? '+' : (first.split('+').at(-1) ?? '');
    return [...last].length === 1 || last === 'Space';
  }
  const openKeys = $derived(
    (
      [
        { how: 'here', id: 'open' },
        { how: 'stay', id: 'file.openNewTab' },
        { how: 'tab', id: 'file.openNewTabFocus' },
        ...(canWindow ? [{ how: 'window', id: 'file.openNewWindow' }] : []),
      ] as { how: How; id: 'open' | 'file.openNewTab' | 'file.openNewTabFocus' | 'file.openNewWindow' }[]
    ).map((h) => ({ how: h.how, keys: hotkeys.keys(h.id).filter((k) => !isTextKey(k)) })),
  );

  let query = $state('');
  let dirsOnly = $state(false);
  let index = $state(0);
  let list: { keydown(e: KeyboardEvent): boolean } | undefined = $state();

  const canToggleDirsOnly = $derived(!!search && !!dirsOnlyTitle);
  const activeTitle = $derived(search && dirsOnly && dirsOnlyTitle ? dirsOnlyTitle : title);
  const parsed = $derived({
    words: search ? jumpQuery(query) : query.trim().toLowerCase().split(/\s+/).filter(Boolean),
    dirsOnly: canToggleDirsOnly && dirsOnly,
  });
  const matches = (e: NavEntry, { words, dirsOnly }: typeof parsed) => (!e.file || (!dirsOnly && words.length > 0)) && matchesJumpEntry(e, words, !!search);
  const matched = $derived(entries.filter((e) => matches(e, parsed)));
  const typed = $derived(typedSearch?.(query) ?? null);
  let completion = $state.raw<{ input: TypedSearch; hits: NavEntry[] } | null>(null);
  const completed = $derived(completion?.input === typed ? completion : null);
  const typedAll = $derived(completed?.hits ?? typed?.hits ?? []);
  const typedHits = $derived(typedAll.slice(0, MAX_HITS));
  $effect(() => {
    const input = typed;
    if (!input?.complete) return;
    const complete = input.complete;
    let alive = true;
    const timer = setTimeout(() => {
      void complete().then((hits) => {
        if (alive) completion = { input, hits };
      }, () => {
        if (alive) completion = { input, hits: input.hits };
      });
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  });

  // 結果が来るまでは、前の結果のうちいまの入力にも合うものだけを出す（前の入力にしか合わない項目を Enter で開かないように）
  let shown = $state.raw<NavEntry[]>([]);
  let note = $state('');
  let settled = $state(false);
  $effect(() => {
    if (!search) return;
    if (typed) {
      shown = [];
      note = '';
      return;
    }
    const q = parsed;
    const es = matched;
    let alive = true;
    untrack(() => {
      shown = shown.filter((e) => matches(e, q));
      settled = false;
    });
    const stop = search({ ...q, entries: es }, (a) => {
      if (!alive) return;
      shown = a.hits.slice(0, MAX_HITS);
      note = a.note ?? '';
      settled = a.done !== false;
    });
    return () => {
      alive = false;
      stop();
    };
  });
  const hits = $derived<NavEntry[]>(typed ? typedHits : search ? shown.filter((e) => matches(e, parsed) && (!available || available(e))) : matched.slice(0, MAX_HITS));

  // 先頭のままなら結果が変わっても先頭に付き、選んだら同じキーの候補を選び続ける（消えたら先頭へ）
  let pinned: string | null = null;
  /** こちらで index を変えた（利用者が選んだのではない）ことを、次の index の変化で見分ける目印 */
  let setByCode = false;
  const select = (i: number): void => {
    if (i !== index) setByCode = true;
    index = i;
  };
  $effect(() => {
    const hs = hits;
    untrack(() => {
      const i = pinned === null ? -1 : hs.findIndex((e) => e.key === pinned);
      if (i >= 0) select(i);
      else {
        pinned = null;
        select(0);
      }
    });
  });
  $effect(() => {
    const i = index;
    untrack(() => {
      if (setByCode) setByCode = false;
      else pinned = hits[i]?.key ?? null;
    });
  });

  // ここではスクロールしない（SuggestList がする。重ねると、ホイールのスクロールとぶつかる）

  function pick(e: NavEntry, how: How = 'here'): void {
    if (typed ? !typedHits.some((hit) => hit.key === e.key) : search && (!matches(e, parsed) || (available && !available(e)))) return;
    onclose();
    if (how === 'tab') e.openTab();
    else if (how === 'stay') (e.openTabStay ?? e.openTab)();
    else if (how === 'window') e.openWindow?.();
    else e.open();
  }

  function onKey(ev: KeyboardEvent): void {
    if (ev.isComposing) return;
    if (canToggleDirsOnly && ev.key === 'Tab' && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !ev.shiftKey) {
      ev.preventDefault();
      dirsOnly = !dirsOnly;
      return;
    }
    const hit = hits[index];
    if (hit) {
      for (const h of openKeys) {
        if (matchesHotkey(ev, h.keys)) {
          ev.preventDefault();
          pick(hit, h.how);
          return;
        }
      }
    }
    list?.keydown(ev);
  }
</script>

<Modal title={activeTitle} {onclose} width={480}>
  <TextInput bind:value={query} aria-label={activeTitle} autocomplete="off" spellcheck={false} onkeydown={onKey} />
  {#if hits.length > 0}
    <SuggestList bind:this={list} items={hits} bind:index label={activeTitle} key={(e) => e.key} class="bookmark-search-list scroll" onpick={(e) => pick(e)} {onclose}>
      {#snippet item(e)}
        <span class="bookmark-search-name">{e.label}</span>
        {#if e.title}<span class="muted bookmark-search-path">{e.title}</span>{/if}
      {/snippet}
    </SuggestList>
  {:else if typed ? !typed.complete || completed !== null : !search || settled}
    <p class="muted bookmark-search-none">{entries.length === 0 && !search ? none : '見つかりません'}</p>
  {/if}
  {#if note}<p class="muted bookmark-search-note">{note}</p>{/if}
</Modal>

<style>
  :global(.bookmark-search-list) {
    position: static;
    max-height: 50vh;
    margin-top: var(--space-3);
  }
  .bookmark-search-name {
    display: block;
  }
  .bookmark-search-path {
    display: block;
    font-size: var(--fs-sm);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bookmark-search-note {
    margin: var(--space-2) 0 0;
    font-size: var(--fs-sm);
    white-space: pre-line;
  }
  .bookmark-search-none {
    margin: var(--space-3) 0 0;
  }
</style>
