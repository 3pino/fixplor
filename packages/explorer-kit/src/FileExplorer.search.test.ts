// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import FileExplorer from './FileExplorer.svelte';
import { createExplorer, type Explorer } from './explorer';
import { PLAIN_RULES, dir, fakeApi, fakeHost, fakeUrls, file } from './test-support/fakes';
import type { Entry, ExplorerApi, ExplorerHost, Rules, SearchOutcome, SearchQuery } from './types';

// 検索の画面: 名前の絞り込み（フォルダの一覧を、名前で絞る）と、サブフォルダも探す（置き場所の search）。

const tick = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  document.body.innerHTML = '';
});

const TREE = [dir('docs'), dir('docs/sub'), file('a.txt'), file('Cat.png'), file('docs/cat.txt'), file('docs/sub/dog.md'), file('docs/sub/CAT2.txt')];

type Searcher = (q: SearchQuery, on: { hits(e: Entry[]): void; signal: AbortSignal }) => Promise<SearchOutcome>;

function open(opts: { search?: Searcher; grep?: ExplorerApi['grep']; tree?: Entry[]; host?: Partial<ExplorerHost>; rankNameSearch?: Explorer['rankNameSearch']; rules?: Rules } = {}) {
  const api: ExplorerApi & { tree: Map<string, Entry> } = fakeApi(opts.tree ?? TREE);
  if (opts.search) api.search = opts.search;
  if (opts.grep) api.grep = opts.grep;
  const host = fakeHost(opts.host);
  const explorer: Explorer = createExplorer({
    api, urls: fakeUrls, rules: opts.rules ?? PLAIN_RULES, host, labels: { root: 'いちばん上', upload: 'アップロード' },
    viewStore: { read: () => ({}), write: () => {} }, searchDelayMs: 0, rankNameSearch: opts.rankNameSearch,
  });
  explorer.selection.desktop = true;
  const target = document.createElement('div');
  document.body.append(target);
  const app = mount(FileExplorer, { target, props: { explorer } });
  cleanup = () => void unmount(app);
  const names = (): string[] => [...target.querySelectorAll('.file-explorer-name-text')].map((n) => n.textContent ?? '');
  const hits = (): string[] => [...target.querySelectorAll('.file-explorer-hit-name')].map((n) => n.textContent ?? '');
  const input = (): HTMLInputElement => target.querySelector<HTMLInputElement>('input[aria-label="名前で検索"]')!;
  const type = async (text: string): Promise<void> => {
    input().value = text;
    input().dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  };
  const status = (): string => target.querySelector('.file-explorer-search-status')?.textContent ?? '';
  const recursive = async (): Promise<void> => {
    const box = target.querySelector<HTMLInputElement>('.file-explorer-search-sub input')!;
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
  };
  const openBar = async (): Promise<void> => {
    target.querySelector<HTMLButtonElement>('button[aria-label="検索"]')!.click();
    await tick();
  };
  const command = (id: string): boolean => (app as unknown as { runCommand(id: string): boolean }).runCommand(id);
  return { api, explorer, host, target, names, hits, input, type, status, recursive, openBar, command };
}

const key = async (init: KeyboardEventInit): Promise<void> => {
  window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
  await tick();
};

describe('ゴミ箱の中の検索', () => {
  it('結果のゴミ箱の項目は、Delete でもメニューの「完全削除」でも、確認のうえで完全に削除する', async () => {
    const item: Entry = { ...file('.trash/a'), name: 'a', trash: { kind: 'item', entry: { id: 'id-a', original_path: 'docs/a.txt', kind: 'file', size: 1, deleted_at: 0 } } };
    const root: Entry = { ...dir('.trash'), trash: { kind: 'root' } };
    const t = open({ rules: { ...PLAIN_RULES, trashDir: '.trash' }, tree: [root, item], search: async (_q, on) => (on.hits([{ ...item, name: 'a.txt' }]), { partial: null }) });
    await tick();
    t.explorer.nav.open('.trash');
    await tick();
    await t.openBar();
    await t.type('a');
    const row = (): HTMLElement => t.target.querySelector<HTMLElement>('.file-explorer-hit-row')!;
    await key({ key: 'Home' });
    expect(t.explorer.selection.paths()).toEqual(['.trash/a']);
    await key({ key: 'Delete' });
    expect(t.host.confirm).toHaveBeenCalledTimes(1);
    expect(t.api.purge).toHaveBeenCalledWith('id-a');
    await t.type('');
    await t.type('a');
    row().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await tick();
    [...t.target.querySelectorAll<HTMLButtonElement>('.file-explorer-context [role="menuitem"]')].find((b) => b.textContent?.trim() === '完全削除')!.click();
    await tick();
    expect(t.api.purge).toHaveBeenCalledTimes(2);
    expect(t.api.trash).not.toHaveBeenCalled();
  });
});

describe('名前の絞り込み', () => {
  it('虫めがねで検索の欄が開く（入力にフォーカス）。入力で、いまのフォルダの一覧を名前で絞る（大文字小文字は区別しない）。閉じると戻る', async () => {
    const t = open();
    await tick();
    expect(t.target.querySelector('.file-explorer-search')).toBeNull();
    await t.openBar();
    expect(document.activeElement).toBe(t.input());
    await t.type('cat');
    expect(t.names()).toEqual(['Cat.png']);
    await t.type('A');
    expect(t.names()).toEqual(['a.txt', 'Cat.png']);
    await t.type('zzz');
    expect(t.names()).toEqual([]);
    expect(t.target.textContent).toContain('「zzz」を含む項目は、このフォルダにありません');
    await t.type('');
    expect(t.names()).toEqual(['docs', 'a.txt', 'Cat.png']);
    await t.type('cat');
    t.target.querySelector<HTMLButtonElement>('button[aria-label="検索を閉じる"]')!.click();
    await tick();
    expect(t.target.querySelector('.file-explorer-search')).toBeNull();
    expect(t.names()).toEqual(['docs', 'a.txt', 'Cat.png']);
  });

  it('Ctrl+F で開く（開いていれば入力を選ぶ）。Esc で閉じて、絞り込みも解く', async () => {
    const t = open();
    await tick();
    const ev = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(ev);
    await tick();
    expect(ev.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(t.input());
    await t.type('a.t');
    expect(t.names()).toEqual(['a.txt']);
    t.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick();
    expect(t.target.querySelector('.file-explorer-search')).toBeNull();
    expect(t.names()).toEqual(['docs', 'a.txt', 'Cat.png']);
    // 開いているときの Ctrl+F は、入力の文字を選ぶ（打ち直せる）。ほかのキーは、何もしない
    await t.openBar();
    await t.type('abc');
    t.input().setSelectionRange(0, 0);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
    expect([t.input().selectionStart, t.input().selectionEnd]).toEqual([0, 3]);
    t.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick();
    const g = new KeyboardEvent('keydown', { key: 'g', ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(g);
    await tick();
    expect(g.defaultPrevented).toBe(false);
    expect(t.target.querySelector('.file-explorer-search')).toBeNull();
    // Shift・Alt が付いた F は別の操作
    const other = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
  });

  it('サブフォルダの検索が無い置き場所には、「サブフォルダも」を出さない。ある置き場所には出す', async () => {
    const a = open();
    await tick();
    await a.openBar();
    expect(a.target.querySelector('.file-explorer-search-sub')).toBeNull();
    cleanup?.();
    document.body.innerHTML = '';
    const b = open({ search: async () => ({ partial: null }) });
    await tick();
    await b.openBar();
    expect(b.target.querySelector('.file-explorer-search-sub')).not.toBeNull();
  });

  it('絞り込みは置き場所に頼まない（サブフォルダも、を外していれば search を呼ばない）', async () => {
    const search = vi.fn<Searcher>(async () => ({ partial: null }));
    const t = open({ search });
    await tick();
    await t.openBar();
    const box = t.target.querySelector<HTMLInputElement>('.file-explorer-search-sub input')!;
    expect(box.checked).toBe(true); // 既定は、サブフォルダも探す
    box.checked = false;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    await t.type('cat');
    expect(search).not.toHaveBeenCalled();
    expect(t.names()).toEqual(['Cat.png']);
  });

  it('名前が打った文字で始まる項目を先にする（それぞれの中は、いつもの並び）', async () => {
    const t = open();
    await tick();
    await t.openBar();
    await t.type('t');
    // いつもの並びは a.txt・Cat.png（docs は t を含まない）。「t」で始まるものは無いので、そのまま
    expect(t.names()).toEqual(['a.txt', 'Cat.png']);
    await t.type('c');
    expect(t.names()).toEqual(['Cat.png', 'docs']);
  });

  it('uses host ranking and discards a response for the previous filter', async () => {
    const pending = new Map<string, (paths: string[]) => void>();
    const t = open({ rankNameSearch: (_dir, text) => new Promise((resolve) => pending.set(text, resolve)) });
    await t.openBar();
    await t.type('a');
    await vi.waitFor(() => expect(pending.has('a')).toBe(true));
    await t.type('t');
    await vi.waitFor(() => expect(pending.has('t')).toBe(true));
    pending.get('t')!(['Cat.png', 'a.txt']);
    await tick();
    expect(t.names()).toEqual(['Cat.png', 'a.txt']);
    pending.get('a')!(['a.txt', 'Cat.png']);
    await tick();
    expect(t.names()).toEqual(['Cat.png', 'a.txt']);
  });

  it('Enter で、入力欄を離れて一覧の先頭へ。そこから矢印で移り、先頭から上へで入力欄へ戻る', async () => {
    const t = open();
    await tick();
    await t.openBar();
    await t.type('a');
    expect(t.names()).toEqual(['a.txt', 'Cat.png']);
    t.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick();
    const rowOf = (name: string): Element | null | undefined => [...t.target.querySelectorAll('.file-explorer-item')].find((li) => li.textContent?.includes(name))?.querySelector('.file-explorer-row');
    expect(document.activeElement).toBe(rowOf('a.txt'));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await tick();
    expect(document.activeElement).toBe(rowOf('Cat.png'));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    await tick();
    expect(document.activeElement).toBe(t.input());
  });
});

const finder: Searcher = async (q, on) => {
  const found = TREE.filter((e) => e.path.startsWith(q.dir === '' ? '' : q.dir + '/') && e.name.toLowerCase().includes(q.text.toLowerCase()));
  on.hits(found);
  return { partial: null };
};

describe('サブフォルダも探す', () => {

  it('文字を入れると、置き場所に頼んで、一覧が検索結果（名前・場所）に替わる。件数を出す', async () => {
    const search = vi.fn<Searcher>(finder);
    const t = open({ search });
    await tick();
    await t.openBar();
    await t.recursive();
    // 文字が無いうちは、フォルダの一覧のまま
    expect(t.names()).toEqual(['docs', 'a.txt', 'Cat.png']);
    expect(search).not.toHaveBeenCalled();
    await t.type('cat');
    expect(search.mock.calls[0][0]).toEqual({ dir: '', text: 'cat' });
    expect(t.hits().sort()).toEqual(['CAT2.txt', 'Cat.png', 'cat.txt']);
    const places = [...t.target.querySelectorAll('.file-explorer-hit')].map((li) => `${li.querySelector('.file-explorer-hit-name')!.textContent}@${li.querySelector('.file-explorer-hit-place')!.textContent}`);
    expect(places.sort()).toEqual(['CAT2.txt@docs/sub', 'Cat.png@このフォルダ', 'cat.txt@docs']);
    expect(t.status()).toBe('3 件');
    expect(t.names()).toEqual([]);
  });

  it('uses host ranking for recursive name matches too', async () => {
    const t = open({ search: finder, rankNameSearch: async (_dir, _text, entries) => entries.map((e) => e.path).reverse() });
    await t.openBar();
    await t.type('cat');
    await vi.waitFor(() => expect(t.hits()).toEqual(['CAT2.txt', 'cat.txt', 'Cat.png']));
  });

  it('結果も、名前が打った文字で始まるものを先にする。Enter で結果の先頭へ移り、矢印で移って Enter で開く', async () => {
    const t = open({ search: finder });
    await tick();
    await t.openBar();
    await t.recursive();
    await t.type('c');
    expect(t.hits()).toEqual(['Cat.png', 'cat.txt', 'CAT2.txt', 'docs']);
    t.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick();
    const rows = (): Element[] => [...t.target.querySelectorAll('.file-explorer-hit-row')];
    expect(document.activeElement).toBe(rows()[0]);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await tick();
    expect(document.activeElement).toBe(rows()[3]);
    (document.activeElement as HTMLButtonElement).click();
    await tick();
    expect(t.target.querySelector('.file-explorer-search')).toBeNull();
    expect(t.explorer.nav.dir).toBe('docs');
  });

  it('見つからないときは「見つかりません」。途中で止めたときは、件数と「検索停止中」（止めた理由は出さない）', async () => {
    const t = open({ search: async () => ({ partial: null }) });
    await tick();
    await t.openBar();
    await t.recursive();
    await t.type('nothing');
    expect(t.target.querySelector('.file-explorer-status')!.textContent).toContain('見つかりません');
    expect(t.status()).toBe('見つかりません');
    cleanup?.();
    document.body.innerHTML = '';
    const p = open({ search: async (_q, on) => (on.hits([file('x1.txt')]), { partial: 'scan' }) });
    await tick();
    await p.openBar();
    await p.recursive();
    await p.type('x');
    expect(p.status()).toBe('1 件（検索停止中）');
  });

  it('while searching, the loader follows the count. A failure says why', async () => {
    let release: (o: SearchOutcome) => void = () => {};
    const t = open({ search: (_q, on) => new Promise((r) => ((release = r), on.hits([file('x.txt')]))) });
    await tick();
    await t.openBar();
    await t.recursive();
    await t.type('x');
    const loader = (): Element | null => t.target.querySelector('.file-explorer-search > .loader');
    expect(t.status()).toBe('1 件');
    expect(loader()?.textContent).toBe('検索中');
    release({ partial: null });
    await tick();
    expect(t.status()).toBe('1 件');
    expect(loader()).toBeNull();
    cleanup?.();
    document.body.innerHTML = '';
    const f = open({ search: async () => Promise.reject(new Error('読めませんでした')) });
    await tick();
    await f.openBar();
    await f.recursive();
    await f.type('x');
    expect(f.status()).toBe('検索できませんでした: 読めませんでした');
  });

  it('フォルダの結果は中へ、ファイルの結果は既定のアプリへ。拡大表示はプレビューの操作だけ', async () => {
    const t = open({ search: finder });
    await tick();
    await t.openBar();
    await t.recursive();
    await t.type('a');
    const rows = (name: string): HTMLButtonElement => [...t.target.querySelectorAll<HTMLButtonElement>('.file-explorer-hit-row')].find((b) => b.textContent!.includes(name))!;
    rows('Cat.png').click();
    await tick();
    expect(t.host.download.file).toHaveBeenCalledWith({ url: 'fake://Cat.png', name: 'Cat.png' });
    expect(t.host.openViewer).not.toHaveBeenCalled();
    rows('Cat.png').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    await tick();
    expect(t.host.openViewer).toHaveBeenCalledOnce();
    rows('a.txt').click();
    await tick();
    expect(t.host.download.file).toHaveBeenCalledWith({ url: 'fake://a.txt', name: 'a.txt' });
    await t.type('sub');
    rows('sub').click();
    await tick();
    expect(t.explorer.nav.dir).toBe('docs/sub');
    expect(t.target.querySelector('.file-explorer-search')).toBeNull();
    expect(t.names()).toEqual(['CAT2.txt', 'dog.md']);
  });

  it('「場所を開く」で、その項目のあるフォルダへ移り、項目を選ぶ。検索は閉じる', async () => {
    const t = open({ search: finder });
    await tick();
    await t.openBar();
    await t.recursive();
    await t.type('dog');
    t.target.querySelector<HTMLButtonElement>('button[aria-label="dog.md のある場所を開く"]')!.click();
    await tick();
    expect(t.explorer.nav.dir).toBe('docs/sub');
    expect(t.explorer.selection.paths()).toEqual(['docs/sub/dog.md']);
    expect(t.target.querySelector('.file-explorer-search')).toBeNull();
  });

  it('フォルダを変えると、新しいフォルダで探し直す。文字を打ち直すと、前の検索は中止する', async () => {
    const seen: { q: SearchQuery; signal: AbortSignal }[] = [];
    const t = open({ search: async (q, on) => (seen.push({ q, signal: on.signal }), on.hits([]), { partial: null }) });
    await tick();
    await t.openBar();
    await t.recursive();
    await t.type('c');
    expect(seen.map((s) => s.q)).toEqual([{ dir: '', text: 'c' }]);
    t.explorer.nav.open('docs');
    await tick();
    expect(seen.map((s) => s.q)).toEqual([{ dir: '', text: 'c' }, { dir: 'docs', text: 'c' }]);
    await t.type('ca');
    expect(seen.at(-1)!.q).toEqual({ dir: 'docs', text: 'ca' });
  });

  it('戻る（addBack）は、開いている検索を閉じる', async () => {
    const backs: (() => void)[] = [];
    const t = open({ search: finder, host: { addBack: (run) => (backs.push(run), () => {}) } });
    await tick();
    await t.openBar();
    expect(backs.length).toBeGreaterThan(0);
    backs.at(-1)!();
    await tick();
    expect(t.target.querySelector('.file-explorer-search')).toBeNull();
  });

  it('探しているあいだは止めるボタンを出す。止めると検索は中止して、そこまでの結果が残る', async () => {
    let signal: AbortSignal | undefined;
    const t = open({
      search: (_q, on) =>
        new Promise((_resolve, reject) => {
          signal = on.signal;
          on.signal.addEventListener('abort', () => reject(new Error('中止')));
          on.hits([file('x.txt')]);
        }),
    });
    await tick();
    await t.openBar();
    await t.type('x');
    const stop = (): HTMLButtonElement | null => t.target.querySelector('button[aria-label="検索を停止"]');
    stop()!.click();
    await tick();
    expect(signal!.aborted).toBe(true);
    expect(t.hits()).toEqual(['x.txt']);
    expect(t.status()).toBe('1 件（検索停止中）');
    expect(stop()).toBeNull();
  });

  /** The results of "cat": Cat.png, docs/cat.txt, docs/sub/CAT2.txt */
  const openResults = async () => {
    const t = open({ search: finder });
    await tick();
    await t.openBar();
    await t.type('cat');
    const enter = async (): Promise<void> => {
      t.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await tick();
    };
    const menu = async (name: string): Promise<void> => {
      const row = [...t.target.querySelectorAll('.file-explorer-hit-row')].find((b) => b.querySelector('.file-explorer-hit-name')!.textContent === name)!;
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await tick();
    };
    const choose = async (label: string): Promise<void> => {
      [...document.querySelectorAll<HTMLButtonElement>('.menu-item')].find((b) => b.textContent?.trim() === label)!.click();
      await tick();
    };
    return { ...t, enter, menu, choose };
  };

  it('矢印はサブフォルダの結果を順に移る。Shift を付けても複数は選ばず、Ctrl+A は隠れた一覧を選ばない', async () => {
    const t = await openResults();
    await t.enter();
    expect(t.explorer.selection.paths()).toEqual(['Cat.png']);
    await key({ key: 'ArrowDown' });
    expect(t.explorer.selection.paths()).toEqual(['docs/cat.txt']);
    await key({ key: 'ArrowDown', shiftKey: true });
    expect(t.explorer.selection.paths()).toEqual(['docs/sub/CAT2.txt']);
    await key({ key: 'a', ctrlKey: true });
    expect(t.explorer.selection.paths()).toEqual(['docs/sub/CAT2.txt']);
  });

  it.each([true, false])('一覧の項目にカーソルがあっても、入力欄からフォーカスを奪わない（サブフォルダも: %s）', async (recursive) => {
    const t = open({ search: finder });
    await tick();
    await key({ key: 'ArrowDown' });
    expect(t.explorer.selection.paths()).toEqual(['docs']);
    await t.openBar();
    if (!recursive) {
      const box = t.target.querySelector<HTMLInputElement>('.file-explorer-search-sub input')!;
      box.checked = false;
      box.dispatchEvent(new Event('change', { bubbles: true }));
      await tick();
    }
    await t.type('cat');
    expect(recursive ? t.hits() : t.names()).toContain('Cat.png');
    expect(document.activeElement).toBe(t.input());
  });

  it('結果の右クリックのメニューでコピー・削除ができる。削除した結果は一覧から外れる', async () => {
    const t = await openResults();
    await t.menu('cat.txt');
    await t.choose('コピー');
    expect(t.explorer.buffer.items.map((i) => i.path)).toEqual(['docs/cat.txt']);
    await t.menu('cat.txt');
    await t.choose('削除');
    expect(t.api.trash).toHaveBeenCalledWith('docs/cat.txt');
    expect(t.hits()).toEqual(['Cat.png', 'CAT2.txt']);
    await t.menu('CAT2.txt');
    await t.choose('プロパティ');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('CAT2.txt');
  });

  it('タッチ（長押し）のメニューは、結果を選ばずに、その結果へ効く', async () => {
    const t = await openResults();
    t.explorer.selection.desktop = false;
    await t.menu('CAT2.txt');
    expect(t.explorer.selection.paths()).toEqual([]);
    await t.choose('場所を開く');
    expect(t.explorer.nav.dir).toBe('docs/sub');
  });

  it('切り取り・削除のキーは、選んだ結果が対象', async () => {
    const t = await openResults();
    await t.enter();
    await key({ key: 'ArrowDown' });
    await key({ key: 'x', ctrlKey: true });
    expect([t.explorer.buffer.mode, t.explorer.buffer.items.map((i) => i.path)]).toEqual(['move', ['docs/cat.txt']]);
    await key({ key: 'ArrowDown' });
    await key({ key: 'Delete' });
    expect(t.api.trash).toHaveBeenCalledExactlyOnceWith('docs/sub/CAT2.txt');
    expect(t.hits()).toEqual(['Cat.png', 'cat.txt']);
  });
});

describe('見えていない項目は、操作の対象にしない', () => {
  const grepper: NonNullable<ExplorerApi['grep']> = async (_q, on) => {
    on.hits([{ entry: file('docs/cat.txt'), matches: [{ line: 1, text: 'cat' }] }]);
    return { partial: null };
  };

  const startSearch = async (t: ReturnType<typeof open>, kind: 'filter' | 'sub' | 'content'): Promise<void> => {
    await t.openBar();
    if (kind === 'content') [...t.target.querySelectorAll<HTMLButtonElement>('.file-explorer-search-mode')].find((b) => b.textContent === '内容')!.click();
    if (kind === 'filter') {
      const box = t.target.querySelector<HTMLInputElement>('.file-explorer-search-sub input')!;
      box.checked = false;
      box.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await tick();
    const input = t.target.querySelector<HTMLInputElement>('.file-explorer-search input')!;
    input.value = 'cat';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  };
  const toolbar = (t: ReturnType<typeof open>, label: string): HTMLButtonElement => t.target.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const renaming = (t: ReturnType<typeof open>): Element | null => t.target.querySelector('.file-explorer-rename');

  it.each(['filter', 'sub', 'content'] as const)('選んでいた項目が検索で見えなくなったら、削除・コピー・切り取り・名前の変更の対象にしない（%s）', async (kind) => {
    const confirm = vi.fn(async () => true);
    const t = open({ search: finder, grep: grepper, host: { confirm } });
    await tick();
    await key({ key: 'ArrowDown' });
    await key({ key: 'ArrowDown' });
    expect(t.explorer.selection.paths()).toEqual(['a.txt']);
    await startSearch(t, kind);
    t.input()?.blur();

    expect(t.explorer.selection.paths()).toEqual([]);
    for (const label of ['コピー', '切り取り', '削除']) expect(toolbar(t, label).disabled, label).toBe(true);
    expect(t.target.querySelector('button[aria-label="すべて選択"]')).toBeNull();
    await key({ key: 'Delete' });
    await key({ key: 'Delete', shiftKey: true });
    await key({ key: 'c', ctrlKey: true });
    await key({ key: 'x', ctrlKey: true });
    for (const id of ['trash', 'delete', 'copy', 'cut']) expect(t.command(id), id).toBe(false);
    await tick();
    expect(t.api.trash).not.toHaveBeenCalled();
    expect(t.api.purge).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(t.explorer.buffer.items).toEqual([]);

    // すべて選択は、絞り込みでは見えている項目のみ。結果の後ろの一覧は選ばない
    await key({ key: 'a', ctrlKey: true });
    expect(t.explorer.selection.paths()).toEqual(kind === 'filter' ? ['Cat.png'] : []);

    // 名前の変更は、絞り込みでは見えているカーソルの項目へ。検索の結果を出している間はしない
    expect(t.command('rename')).toBe(kind === 'filter');
    await tick();
    const field = renaming(t);
    expect(field?.closest('.file-explorer-item')?.getAttribute('data-path') ?? null).toBe(kind === 'filter' ? 'Cat.png' : null);
    field?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

    // 検索を閉じても、外した選択は戻らない。名前の入力欄も出ない
    t.explorer.search.close();
    await tick();
    expect(t.explorer.selection.paths()).not.toContain('a.txt');
    expect(renaming(t)).toBeNull();
  });

  it('絞り込んでも、見えている項目の選択は残り、操作はその項目のみへ効く', async () => {
    const t = open({ search: finder });
    await tick();
    t.explorer.selection.replace(['a.txt', 'Cat.png']);
    await startSearch(t, 'filter');
    t.input().blur();
    expect(t.explorer.selection.paths()).toEqual(['Cat.png']);
    t.target.querySelector('.file-explorer-item[data-path="Cat.png"] .file-explorer-row')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await tick();
    [...document.querySelectorAll<HTMLButtonElement>('.menu-item')].find((b) => b.textContent?.trim() === 'プロパティ')!.click();
    await tick();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Cat.png');
    expect(dialog.textContent).not.toContain('a.txt');
    expect(dialog.textContent).not.toContain('2 項目');
    dialog.querySelector<HTMLButtonElement>('button[aria-label="閉じる"]')?.click();
    dialog.remove();
    document.querySelector('.menu-backdrop')?.remove();
    await key({ key: 'Delete' });
    expect(t.api.trash).toHaveBeenCalledExactlyOnceWith('Cat.png');
  });

  it('サブフォルダの結果に出ている、開いているフォルダの項目は、名前を変える状態にしない（入力欄は結果に出ない）', async () => {
    const t = open({ search: finder });
    await tick();
    await startSearch(t, 'sub');
    t.input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick();
    expect(t.explorer.selection.paths()).toEqual(['Cat.png']);
    expect(t.command('rename')).toBe(false);
    t.explorer.search.close();
    await tick();
    expect(renaming(t)).toBeNull();
  });

  it('隠しファイルの表示をやめたら、隠しファイルは選択から外す', async () => {
    let showHidden = true;
    const t = open({ tree: [...TREE, { ...file('.env'), hidden: true }] });
    vi.mocked(t.api.list).mockImplementation(async (path) => [...t.api.tree.values()].filter((e) => !e.path.slice(path === '' ? 0 : path.length + 1).includes('/') && (showHidden || !e.hidden)));
    t.explorer.index.invalidateAll!([]);
    await tick();
    t.explorer.selection.replace(['.env', 'a.txt']);
    await tick();
    expect(t.explorer.selection.paths()).toEqual(['.env', 'a.txt']);
    showHidden = false;
    t.explorer.index.invalidateAll!(['']);
    t.explorer.nav.reload(true);
    await tick();
    expect(t.names()).not.toContain('.env');
    expect(t.explorer.selection.paths()).toEqual(['a.txt']);
  });
});
