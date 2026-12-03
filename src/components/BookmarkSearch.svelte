<script lang="ts">
  import Modal from '@3pino/ui-kit-web/Modal.svelte';
  import SuggestList from '@3pino/ui-kit-web/SuggestList.svelte';
  import TextInput from '@3pino/ui-kit-web/TextInput.svelte';
  import type { NavEntry } from './PlacesNav.svelte';
  import { formatHotkey, matchesHotkey } from '@3pino/app-kit-web/core/hotkeys';
  import { hotkeys } from '../lib/hotkeys.svelte';

  // ブックマークから検索（ブックマークとドライブ）と、フォルダへジャンプ（よく使う順の履歴を含む）の共通の画面: 名前や場所を打って絞り込む。↑↓で選ぶ。Esc で閉じる。
  // 候補の並びは、渡された順（ジャンプは、よく使う順）。
  // 開き方は、設定のホットキー（開く・新しいタブで開く・新しいタブで開いて移る・新しいウィンドウで開く）のとおり。下に、そのキーを小さく出す。
  let {
    entries,
    canWindow,
    onclose,
    title = 'ブックマークから検索',
    none = 'ブックマークがありません',
    nameFirst = false,
    more,
    note = '',
    tier = () => 0,
  }: {
    entries: readonly NavEntry[];
    /** 新しいウィンドウで開けるか（デスクトップだけ） */
    canWindow: boolean;
    onclose: () => void;
    /** 画面の名前（見出し・読み上げ） */
    title?: string;
    /** 候補が 1 つも無いときの案内 */
    none?: string;
    /** 名前（フォルダの名前）の先頭が最初の語と一致するもの、全部の語が当たるものを、パスだけに当たるものより先にする（どれも、渡された順のまま） */
    nameFirst?: boolean;
    /** 絞り込みの語を渡して、続きの候補を非同期に足す（いちばん優先度の低い候補。語が空のときは呼ばない。キーがすでにある候補と重なるものは出さない） */
    more?: (words: string[]) => Promise<NavEntry[]>;
    /** 一覧の下に出す、短い案内 */
    note?: string;
    /** nameFirst の並べ替えをする候補か（0）、渡された順のままにする候補か（それ以外。このグループの候補は、0 の候補の後ろ） */
    tier?: (e: NavEntry) => number;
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
  let list: { keydown(e: KeyboardEvent): boolean } | undefined = $state();

  const words = $derived(query.trim().toLowerCase().split(/\s+/).filter(Boolean));
  /** `more` が足した候補（打つたびに、少し待って引き直す。古い答えは捨てる） */
  let extra = $state.raw<NavEntry[]>([]);
  const MORE_DELAY_MS = 150;
  $effect(() => {
    const ws = words;
    if (!more || ws.length === 0) {
      extra = [];
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      more(ws).then(
        (r) => {
          if (alive) extra = r;
        },
        () => {
          if (alive) extra = [];
        },
      );
    }, MORE_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  });

  const hits = $derived.by(() => {
    const found = entries.filter((e) => {
      const text = `${e.label}\n${e.title ?? ''}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
    if (nameFirst && words.length > 0) {
      // グループ 0（開いたことのあるもの）だけ、名前の先頭が最初の語と一致するもの → 名前に全部の語が当たるもの → それ以外（開いた回数などの順は、どれもこの中での同点として、渡された順のまま）。ほかは渡された順
      const rank = (e: NavEntry): number => {
        const label = e.label.toLowerCase();
        return label.startsWith(words[0]) ? 0 : words.every((w) => label.includes(w)) ? 1 : 2;
      };
      const visited = found.filter((e) => tier(e) === 0);
      const sorted = visited.map((e, i) => ({ e, i, r: rank(e) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.e);
      return withExtra([...sorted, ...found.filter((e) => tier(e) !== 0)].slice(0, MAX_HITS));
    }
    return withExtra(found.slice(0, MAX_HITS));
  });
  /** `more` の候補を、最後に足す（すでにあるものと重なるものは除く） */
  function withExtra(main: NavEntry[]): NavEntry[] {
    if (extra.length === 0) return main;
    const have = new Set(main.map((e) => e.key));
    const entryKeys = new Set(entries.map((e) => e.key));
    return [...main, ...extra.filter((e) => !have.has(e.key) && !entryKeys.has(e.key))];
  }
  // 絞り込みで選びが範囲の外に出ないように
  $effect(() => {
    if (index >= hits.length) index = 0;
  });

  function pick(e: NavEntry, how: How = 'here'): void {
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
          pick(hit, h.how);
          return;
        }
      }
    }
    list?.keydown(ev);
  }
</script>

<Modal {title} {onclose} width={480}>
  <TextInput bind:value={query} aria-label={title} autocomplete="off" spellcheck={false} onkeydown={onKey} />
  {#if hits.length > 0}
    <SuggestList bind:this={list} items={hits} bind:index label={title} key={(e) => e.key} class="bookmark-search-list" onpick={(e) => pick(e)} {onclose}>
      {#snippet item(e)}
        <span class="bookmark-search-name">{e.label}</span>
        {#if e.title}<span class="muted bookmark-search-path">{e.title}</span>{/if}
      {/snippet}
    </SuggestList>
  {:else}
    <p class="muted bookmark-search-none">{entries.length === 0 ? none : '見つかりません'}</p>
  {/if}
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
    overflow-y: auto;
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
  }
  .bookmark-search-none {
    margin: var(--space-3) 0 0;
  }
</style>
