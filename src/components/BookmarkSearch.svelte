<script lang="ts" module>
  /** 探索が出した答え。hits は、いまの並びの全部（前の答えを置き換える）。done が偽の間は、まだ続きがある */
  export type SearchAnswer = { hits: NavEntry[]; note?: string; done?: boolean };
  /** 打つたびに呼ばれる非同期の探索。答えが出るたびに publish を呼ぶ。返す関数は、次の入力・閉じたときに呼ばれる中止 */
  export type Searcher = (query: { words: string[]; entries: NavEntry[]; deep: boolean }, publish: (answer: SearchAnswer) => void) => () => void;
  /** 開く直前の確認の答え。gone が真なら、無くなっている（候補から外す）。偽なら、権限・接続の失敗など（候補は残す） */
  export type Verdict = { ok: true } | { ok: false; gone: boolean; message: string };
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import Modal from '@3pino/ui-kit-web/Modal.svelte';
  import SuggestList from '@3pino/ui-kit-web/SuggestList.svelte';
  import TextInput from '@3pino/ui-kit-web/TextInput.svelte';
  import type { NavEntry } from './PlacesNav.svelte';
  import { formatHotkey, matchesHotkey } from '@3pino/app-kit-web/core/hotkeys';
  import { hotkeys } from '../lib/hotkeys.svelte';

  // ブックマークから検索（ブックマークとドライブ）と、フォルダへジャンプ（よく使う順の履歴を含む）の共通の画面: 名前や場所を打って絞り込む。↑↓で選ぶ。Esc で閉じる。
  // 候補の並びは、渡された順。ジャンプは `search`（非同期。並べるのは Rust）が、答えが出るたびに並びを丸ごと置き換える。
  // 開き方は、設定のホットキー（開く・新しいタブで開く・新しいタブで開いて移る・新しいウィンドウで開く）のとおり。下に、そのキーを小さく出す。
  let {
    entries,
    canWindow,
    onclose,
    title = 'ブックマークから検索',
    none = 'ブックマークがありません',
    search,
    deepLabel,
    verify,
  }: {
    entries: readonly NavEntry[];
    /** 新しいウィンドウで開けるか（デスクトップだけ） */
    canWindow: boolean;
    onclose: () => void;
    /** 画面の名前（見出し・読み上げ） */
    title?: string;
    /** 候補が 1 つも無いときの案内 */
    none?: string;
    /** 打つたびに呼ばれる探索（絞り込み済みの候補と語を渡す）。無ければ、渡された順に絞り込むだけ */
    search?: Searcher;
    /** 「索引の外まで探す」チェックボックスの名前。省くと、チェックボックスは出さない */
    deepLabel?: string;
    /** 開く直前に、選んだ候補が開けるかを確かめる。省くと、確かめずに開く */
    verify?: (entry: NavEntry) => Promise<Verdict>;
  } = $props();

  /** 一度に出す候補の数の上限（履歴が多いときの表示を軽くする。絞り込めば、この外のものも出る） */
  const MAX_HITS = 100;

  type How = 'here' | 'tab' | 'stay' | 'window';
  /**
   * 検索欄で文字を打つのに使うキー（Ctrl・Alt・Meta を含まない、文字・Shift+文字）か。
   * この種類のホットキーは、ここでは無視する（出さない・動かさない）。Enter・矢印・F キーなどは文字ではないので、使える
   */
  function isTextKey(text: string): boolean {
    const first = text.split(' ')[0];
    if (/(?:^|\+)(?:Ctrl|Alt|Meta|Mod)\+/.test(first)) return false;
    const last = first.endsWith('++') ? '+' : (first.split('+').at(-1) ?? '');
    return [...last].length === 1 || last === 'Space';
  }
  const hints = $derived(
    (
      [
        { how: 'here', id: 'open', label: '開く' },
        { how: 'stay', id: 'file.openNewTab', label: '新しいタブで開く' },
        { how: 'tab', id: 'file.openNewTabFocus', label: '新しいタブで開いて移る' },
        ...(canWindow ? [{ how: 'window', id: 'file.openNewWindow', label: '新しいウィンドウで開く' }] : []),
      ] as { how: How; id: 'open' | 'file.openNewTab' | 'file.openNewTabFocus' | 'file.openNewWindow'; label: string }[]
    )
      .map((h) => ({ ...h, keys: hotkeys.keys(h.id).filter((k) => !isTextKey(k)) }))
      .filter((h) => h.keys.length > 0),
  );

  let query = $state('');
  let index = $state(0);
  let deep = $state(false);
  let list: { keydown(e: KeyboardEvent): boolean } | undefined = $state();

  const words = $derived(query.trim().toLowerCase().split(/\s+/).filter(Boolean));
  /** 開く直前の確認で「無い」とわかった候補（この画面を開いているあいだ、出さない） */
  let gone = $state.raw<ReadonlySet<string>>(new Set());
  /** 開けなかった理由（同じ入力のまま、選び直せる） */
  let problem = $state('');

  /** 全部の語が、名前かパスに含まれるか */
  const fits = (e: NavEntry, ws: readonly string[]): boolean => {
    const text = `${e.label}\n${e.title ?? ''}`.toLowerCase();
    return ws.every((w) => text.includes(w));
  };
  const matched = $derived(entries.filter((e) => !gone.has(e.key) && fits(e, words)));

  // 探索の答え（`search` があるとき）。入力のたびに、前の探索を止めて、新しく始める。古い答えは捨てる。
  // 答えが来るまでは、前の答えのうち、いまの入力にも合うものだけを出す（前の入力にしか合わない項目は、Enter で開けない）
  let shown = $state.raw<NavEntry[]>([]);
  let note = $state('');
  let settled = $state(false);
  $effect(() => {
    if (!search) return;
    const ws = words;
    const es = matched;
    const d = deep;
    let alive = true;
    untrack(() => {
      shown = shown.filter((e) => fits(e, ws));
      settled = false;
    });
    const stop = search({ words: ws, entries: es, deep: d }, (a) => {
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
  // 入力を変えたら、前の「開けなかった」の知らせは消す
  $effect(() => {
    void words;
    problem = '';
  });

  const hits = $derived<NavEntry[]>(search ? shown.filter((e) => !gone.has(e.key)) : matched.slice(0, MAX_HITS));

  // 選び方: 先頭のままなら、答えが変わっても先頭に付く。↑↓・マウスで選んだら、答えが変わっても同じ候補（同じキー）を選び続ける（消えたら先頭へ）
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

  // キーで選んだ候補が見える位置まで、一覧をスクロールする
  $effect(() => {
    void index;
    void hits;
    queueMicrotask(() => document.querySelector<HTMLElement>('.bookmark-search-list [aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' }));
  });

  let checking = false;
  async function pick(e: NavEntry, how: How = 'here'): Promise<void> {
    if (verify) {
      if (checking) return;
      checking = true;
      let v: Verdict;
      try {
        v = await verify(e);
      } catch (err) {
        v = { ok: false, gone: false, message: err instanceof Error ? err.message : String(err) };
      } finally {
        checking = false;
      }
      if (!v.ok) {
        if (v.gone) gone = new Set([...gone, e.key]);
        problem = v.message;
        return;
      }
      // 確かめているあいだに入力が変わって、もう合わなくなったときは、開かない
      if (!fits(e, words)) return;
    }
    onclose();
    if (how === 'tab') e.openTab();
    else if (how === 'stay') (e.openTabStay ?? e.openTab)();
    else if (how === 'window') e.openWindow?.();
    else e.open();
  }

  function onKey(ev: KeyboardEvent): void {
    if (ev.isComposing) return;
    const hit = hits[index];
    if (hit) {
      for (const h of hints) {
        if (matchesHotkey(ev, h.keys)) {
          ev.preventDefault();
          void pick(hit, h.how);
          return;
        }
      }
    }
    list?.keydown(ev);
  }
</script>

<Modal {title} {onclose} width={480}>
  <TextInput bind:value={query} aria-label={title} autocomplete="off" spellcheck={false} onkeydown={onKey} />
  {#if deepLabel}
    <label class="bookmark-search-deep"><input type="checkbox" bind:checked={deep} /> {deepLabel}</label>
  {/if}
  {#if hits.length > 0}
    <SuggestList bind:this={list} items={hits} bind:index label={title} key={(e) => e.key} class="bookmark-search-list scroll" onpick={(e) => void pick(e)} {onclose}>
      {#snippet item(e)}
        <span class="bookmark-search-name">{e.label}</span>
        {#if e.title}<span class="muted bookmark-search-path">{e.title}</span>{/if}
      {/snippet}
    </SuggestList>
  {:else if !search || settled}
    <p class="muted bookmark-search-none">{entries.length === 0 && !search ? none : '見つかりません'}</p>
  {/if}
  {#if problem}<p class="bookmark-search-problem" role="alert">{problem}</p>{/if}
  {#if note}<p class="muted bookmark-search-note">{note}</p>{/if}
  {#if hints.length > 0}
    <p class="muted bookmark-search-hints">
      {#each hints as h (h.how)}
        <span class="bookmark-search-hint">{h.label} {#each h.keys as k (k)}<kbd class="kbd">{formatHotkey(k)}</kbd>{' '}{/each}</span>
      {/each}
    </p>
  {/if}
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
  .bookmark-search-hints {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    margin: var(--space-3) 0 0;
    font-size: var(--fs-sm);
  }
  .bookmark-search-note {
    margin: var(--space-2) 0 0;
    font-size: var(--fs-sm);
    white-space: pre-line;
  }
  .bookmark-search-problem {
    margin: var(--space-2) 0 0;
    font-size: var(--fs-sm);
    color: var(--danger);
  }
  .bookmark-search-deep {
    display: block;
    margin: var(--space-2) 0 0;
    font-size: var(--fs-sm);
  }
  .bookmark-search-none {
    margin: var(--space-3) 0 0;
  }
</style>
