// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import BookmarkSearch, { type SearchAnswer, type Searcher } from './BookmarkSearch.svelte';
import type { NavEntry } from './PlacesNav.svelte';

let app: ReturnType<typeof mount> | undefined;
const scrolled = vi.fn();

const entries = (n: number): NavEntry[] =>
  Array.from({ length: n }, (_, i) => ({ key: `k${i}`, label: `folder${i}`, current: false, open: () => {}, openTab: () => {} }));

const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

beforeEach(() => {
  document.body.innerHTML = '';
  // jsdom には scrollIntoView が無い
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled(this.textContent?.trim());
  };
});
afterEach(() => {
  if (app) void unmount(app);
  app = undefined;
  scrolled.mockClear();
});

describe('候補の一覧', () => {
  it('↑↓で選んだ候補が見える位置まで、一覧をスクロールする', async () => {
    app = mount(BookmarkSearch, { target: document.body, props: { entries: entries(30), canWindow: false, onclose: () => {} } });
    await settle();
    scrolled.mockClear();
    const input = document.querySelector<HTMLInputElement>('input')!;
    for (let i = 0; i < 3; i++) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await settle();
    expect(scrolled).toHaveBeenLastCalledWith('folder3');
    // 先頭から ↑ で末尾へ回ったときも、末尾が見える
    for (let i = 0; i < 3; i++) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    await settle();
    expect(scrolled).toHaveBeenLastCalledWith('folder29');
  });

  it('100 件を超える分は、残りの件数を出す', async () => {
    app = mount(BookmarkSearch, { target: document.body, props: { entries: entries(130), canWindow: false, onclose: () => {} } });
    await settle();
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(100);
    expect(document.querySelector('.bookmark-search-note')!.textContent).toBe('他 30 件');
  });
});

describe('探索（フォルダへジャンプ）', () => {
  type Run = { words: string[]; publish: (a: SearchAnswer) => void; stopped: boolean };
  const named = (key: string, label: string, open = vi.fn()): NavEntry => ({ key, label, current: false, open, openTab: () => {} });
  const input = (): HTMLInputElement => document.querySelector<HTMLInputElement>('input[aria-label]')!;
  const type = async (text: string): Promise<void> => {
    input().value = text;
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
  };
  const press = async (key: string): Promise<void> => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    await settle();
  };
  const shown = (): string[] => [...document.querySelectorAll('.bookmark-search-name')].map((e) => e.textContent ?? '');
  const selected = (): string => document.querySelector('[aria-selected="true"] .bookmark-search-name')?.textContent ?? '';

  /** 探索の假物: 呼ばれた回を記録し、答えはあとから手で出す */
  function mountSearch(extra: Record<string, unknown> = {}) {
    const runs: Run[] = [];
    const search: Searcher = ({ words }, publish) => {
      const run: Run = { words, publish, stopped: false };
      runs.push(run);
      return () => (run.stopped = true);
    };
    return { runs, search, extra };
  }

  it('打つとすぐ（固定の待ちなしで）前の探索を止めて新しい探索を始める。古い探索の答えは捨てる', async () => {
    const { runs, search } = mountSearch();
    app = mount(BookmarkSearch, { target: document.body, props: { entries: [named('a', 'alpha')], canWindow: false, onclose: () => {}, search } });
    await settle();
    expect(runs.map((r) => r.words)).toEqual([[]]);
    await type('al');
    await type('alp');
    expect(runs.map((r) => r.words)).toEqual([[], ['al'], ['alp']]);
    expect(runs.map((r) => r.stopped)).toEqual([true, true, false]);
    // 止めた探索があとから答えても、画面は変えない
    runs[1].publish({ hits: [named('old', 'stale-answer')], done: true });
    await settle();
    expect(shown()).not.toContain('stale-answer');
    runs[2].publish({ hits: [named('a', 'alpha')], done: true });
    await settle();
    expect(shown()).toEqual(['alpha']);
  });

  it('答えが来るまでは、前の答えのうちいまの入力にも合うものだけを出す。前の入力にしか合わない項目は Enter で開けない', async () => {
    const openAlpha = vi.fn();
    const openBeta = vi.fn();
    const { runs, search } = mountSearch();
    const all = [named('a', 'alpha', openAlpha), named('b', 'beta', openBeta)];
    app = mount(BookmarkSearch, { target: document.body, props: { entries: all, canWindow: false, onclose: () => {}, search } });
    await settle();
    runs[0].publish({ hits: all, done: true });
    await settle();
    expect(shown()).toEqual(['alpha', 'beta']);
    // beta を選んでから "alp" を打つ（新しい答えはまだ無い）: beta は出ない・開けない
    await press('ArrowDown');
    expect(selected()).toBe('beta');
    await type('alp');
    expect(shown()).toEqual(['alpha']);
    await press('Enter');
    expect(openBeta).not.toHaveBeenCalled();
    expect(openAlpha).toHaveBeenCalledOnce();
  });

  it('選び方: 何も選んでいなければ答えが変わっても先頭に付く。↑↓で選んだら、答えが変わっても同じキーを選び続ける（消えたら先頭）', async () => {
    const { runs, search } = mountSearch();
    const a = named('a', 'alpha');
    const b = named('b', 'beta');
    const c = named('c', 'gamma');
    app = mount(BookmarkSearch, { target: document.body, props: { entries: [a, b, c], canWindow: false, onclose: () => {}, search } });
    await settle();
    runs[0].publish({ hits: [a, b, c], done: false });
    await settle();
    expect(selected()).toBe('alpha');
    // 先頭のままなら、新しい先頭に付く
    runs[0].publish({ hits: [c, a, b], done: false });
    await settle();
    expect(selected()).toBe('gamma');
    // 選んだら、同じ項目を選び続ける
    await press('ArrowDown');
    await press('ArrowDown');
    expect(selected()).toBe('beta');
    runs[0].publish({ hits: [b, c, a], done: false });
    await settle();
    expect(selected()).toBe('beta');
    runs[0].publish({ hits: [c, a, b], done: false });
    await settle();
    expect(selected()).toBe('beta');
    // 選んでいた項目が消えたら、先頭へ
    runs[0].publish({ hits: [c, a], done: true });
    await settle();
    expect(selected()).toBe('gamma');
  });

  it('探索に出していない候補があれば、続きがあることだけを出す。無ければ何も出さない', async () => {
    const { runs, search } = mountSearch();
    app = mount(BookmarkSearch, { target: document.body, props: { entries: [], canWindow: false, onclose: () => {}, search } });
    await settle();
    await type('a');
    const note = (): string | undefined => document.querySelector('.bookmark-search-note')?.textContent ?? undefined;
    runs.at(-1)!.publish({ hits: [named('a', 'alpha')], done: true });
    await settle();
    expect(note()).toBeUndefined();
    runs.at(-1)!.publish({ hits: [named('a', 'alpha')], more: true, done: true });
    await settle();
    expect(note()).toBe('他にもあります');
    await type('ab');
    expect(note()).toBeUndefined();
  });

  it('答えが出そろうまでは「見つかりません」を出さない。終わって空なら出す。案内（note）も一緒に出る', async () => {
    const { runs, search } = mountSearch();
    app = mount(BookmarkSearch, { target: document.body, props: { entries: [named('a', 'alpha')], canWindow: false, onclose: () => {}, search } });
    await settle();
    await type('zzz');
    expect(document.body.textContent).not.toContain('見つかりません');
    runs.at(-1)!.publish({ hits: [], note: '作成中です', done: false });
    await settle();
    expect(document.body.textContent).not.toContain('見つかりません');
    expect(document.body.textContent).toContain('作成中です');
    runs.at(-1)!.publish({ hits: [], note: '作成中です', done: true });
    await settle();
    expect(document.body.textContent).toContain('見つかりません');
    expect(document.body.textContent).toContain('作成中です');
  });

  it('toggles folders-only mode with Tab instead of leading slashes and updates title and hint', async () => {
    const open = vi.fn();
    const file: NavEntry = { ...named('file', 'docs.txt', open), file: true };
    const folder = named('dir', 'docs');
    const runs: { words: string[]; dirsOnly: boolean; publish: (a: SearchAnswer) => void }[] = [];
    const search: Searcher = ({ words, dirsOnly }, publish) => {
      runs.push({ words, dirsOnly, publish });
      return () => {};
    };
    app = mount(BookmarkSearch, {
      target: document.body,
      props: {
        entries: [folder],
        canWindow: false,
        title: 'フォルダやファイルにジャンプ',
        dirsOnlyTitle: 'フォルダにジャンプ',
        onclose: () => {},
        search,
      },
    });
    const dialog = () => document.querySelector('[role="dialog"]')!;
    expect(dialog().getAttribute('aria-label')).toBe('フォルダやファイルにジャンプ');
    expect(document.body.textContent).toContain('フォルダのみに切り替え');
    expect(document.body.textContent).toContain('Tab');

    await type('\\docs');
    expect(runs.at(-1)?.words).toEqual(['docs']);
    expect(runs.at(-1)?.dirsOnly).toBe(false);
    runs.at(-1)!.publish({ hits: [file, folder] });
    await settle();
    expect(shown()).toEqual(['docs.txt', 'docs']);

    await type('/docs/');
    expect(runs.at(-1)?.dirsOnly).toBe(false);
    runs.at(-1)!.publish({ hits: [file, folder] });
    await settle();
    expect(shown()).toEqual(['docs.txt', 'docs']);

    // Tab switches to folders-only immediately without waiting for the next search result
    const tabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    input().dispatchEvent(tabEv);
    await settle();
    expect(tabEv.defaultPrevented).toBe(true);
    expect(dialog().getAttribute('aria-label')).toBe('フォルダにジャンプ');
    expect(document.body.textContent).toContain('フォルダやファイルに切り替え');
    expect(runs.at(-1)?.dirsOnly).toBe(true);
    expect(shown()).toEqual(['docs']);
    await press('Enter');
    expect(open).not.toHaveBeenCalled();

    // Modified Tab does not toggle mode
    const ctrlTab = new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true, cancelable: true });
    input().dispatchEvent(ctrlTab);
    await settle();
    expect(dialog().getAttribute('aria-label')).toBe('フォルダにジャンプ');

    // Tab switches back to folders and files
    await press('Tab');
    expect(dialog().getAttribute('aria-label')).toBe('フォルダやファイルにジャンプ');
    expect(runs.at(-1)?.dirsOnly).toBe(false);
  });
});
