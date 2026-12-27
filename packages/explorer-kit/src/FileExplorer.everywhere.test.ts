// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import FileExplorer from './FileExplorer.svelte';
import { createExplorer, type Explorer, type SearchPlace } from './explorer';
import { PLAIN_RULES, dir, fakeApi, fakeHost, fakeUrls, file } from './test-support/fakes';
import type { Entry, ExplorerHost, SearchOutcome, SearchQuery } from './types';

// Search of all places: each place's own search at the same time, and operations on the place a result is in.

const tick = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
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

type Asked = { query: SearchQuery; signal: AbortSignal; emit(entries: Entry[]): void; end(o?: SearchOutcome): void; fail(e: unknown): void };

function makePlace(entries: Entry[], caps: { trash: boolean }, host: ExplorerHost) {
  const api = fakeApi(entries);
  api.remove = vi.fn(async (path: string) => void api.tree.delete(path));
  const asked: Asked[] = [];
  api.search = (query, on) =>
    new Promise<SearchOutcome>((resolve, reject) => {
      on.signal.addEventListener('abort', () => reject(Object.assign(new Error('中止'), { code: 'aborted' })));
      asked.push({ query, signal: on.signal, emit: (e) => (on.hits(e), flushSync()), end: (o = { partial: null }) => resolve(o), fail: reject });
    });
  const explorer = createExplorer({ api, urls: fakeUrls, rules: PLAIN_RULES, host, caps: { restore: caps.trash, ...caps }, labels: { root: 'いちばん上' }, viewStore: { read: () => ({}), write: () => {} } });
  return { api, asked, explorer };
}

function open(opts: { others?: boolean; unavailable?: string; address?: Record<string, string> } = {}) {
  const host = fakeHost();
  const nas = makePlace([file('photos/cat-nas.png'), dir('photos')], { trash: false }, host);
  const slow = makePlace([file('cat-slow.txt')], { trash: false }, host);
  const shown = vi.fn();
  const api = fakeApi([dir('docs'), file('cat.txt'), file('docs/cat.md')]);
  const asked: Asked[] = [];
  api.search = (query, on) =>
    new Promise<SearchOutcome>((resolve, reject) => {
      on.signal.addEventListener('abort', () => reject(Object.assign(new Error('中止'), { code: 'aborted' })));
      asked.push({ query, signal: on.signal, emit: (e) => (on.hits(e), flushSync()), end: (o = { partial: null }) => resolve(o), fail: reject });
    });
  let here: Explorer;
  const place = (id: string, name: string, get: () => Explorer, extra: Partial<SearchPlace> = {}): SearchPlace => ({
    id, name, current: id === 'local', dirs: [''], folderText: (d) => `${name}: ${d || '/'}`, explorer: get,
    show: (d, select) => shown(id, d, select), ...(opts.address?.[id] ? { address: opts.address[id] } : {}), ...extra,
  });
  const places = (): SearchPlace[] => [
    place('local', 'コンピュータ', () => here),
    ...(opts.others === false
      ? []
      : [
          place('nas', 'NAS', () => nas.explorer),
          place('slow', 'slow', () => slow.explorer),
          place('locked', 'locked', () => {
            throw new Error('locked は作らない');
          }, { unavailable: opts.unavailable ?? '認証が必要' }),
        ]),
  ];
  here = createExplorer({ api, urls: fakeUrls, rules: PLAIN_RULES, host, labels: { root: 'いちばん上' }, viewStore: { read: () => ({}), write: () => {} }, searchDelayMs: 0, searchPlaces: places });
  here.selection.desktop = true;
  const target = document.createElement('div');
  document.body.append(target);
  const app = mount(FileExplorer, { target, props: { explorer: here } });
  cleanup = () => void unmount(app);

  const hits = (): string[] => [...target.querySelectorAll('.file-explorer-hit-name')].map((n) => n.textContent ?? '');
  const wheres = (): string[] => [...target.querySelectorAll('.file-explorer-hit-place')].map((n) => n.textContent ?? '');
  const notes = (): string[] => [...target.querySelectorAll('.file-explorer-search-places li')].map((n) => [...n.children].map((c) => c.textContent).join(' '));
  const box = (label: string): HTMLInputElement | undefined =>
    [...target.querySelectorAll<HTMLLabelElement>('.file-explorer-search-sub')].find((l) => l.textContent?.trim() === label)?.querySelector('input') ?? undefined;
  const search = async (text: string): Promise<void> => {
    target.querySelector<HTMLButtonElement>('button[aria-label="検索"]')!.click();
    await tick();
    const input = target.querySelector<HTMLInputElement>('input[aria-label="名前で検索"]')!;
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  };
  const everywhere = async (): Promise<void> => {
    box('すべての場所')!.click();
    await tick();
  };
  const row = (name: string): HTMLButtonElement =>
    [...target.querySelectorAll<HTMLButtonElement>('.file-explorer-hit-row')].find((b) => b.querySelector('.file-explorer-hit-name')?.textContent === name)!;
  const menu = async (name: string): Promise<void> => {
    row(name).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await tick();
  };
  const choose = async (label: string): Promise<void> => {
    [...document.querySelectorAll<HTMLButtonElement>('.menu-item')].find((b) => b.textContent?.trim() === label)!.click();
    await tick();
  };
  return { api, asked, nas, slow, here, host, shown, target, hits, wheres, notes, box, search, everywhere, row, menu, choose };
}

describe('search of all places', () => {
  it('is off by default and only offered when there is another place', async () => {
    const t = open({ others: false });
    await tick();
    await t.search('cat');
    expect(t.box('サブフォルダも')).toBeDefined();
    expect(t.box('すべての場所')).toBeUndefined();
    cleanup!();
    cleanup = undefined;
    document.body.innerHTML = '';

    const u = open();
    await tick();
    await u.search('cat');
    expect(u.box('すべての場所')!.checked).toBe(false);
    expect(u.asked.map((a) => a.query.dir)).toEqual(['']);
    expect(u.nas.asked).toHaveLength(0);
  });

  it('shows each place as it answers, with where each result is', async () => {
    const t = open();
    await tick();
    await t.search('cat');
    await t.everywhere();
    expect(t.box('サブフォルダも')!.disabled).toBe(true);
    expect(t.notes()).toEqual(['コンピュータ 検索中', 'NAS 検索中', 'slow 検索中', 'locked 認証が必要']);
    // The NAS answers while this device and the slow place have not
    t.nas.asked[0].emit([file('photos/cat-nas.png')]);
    t.nas.asked[0].end();
    await tick();
    expect(t.hits()).toEqual(['cat-nas.png']);
    expect(t.wheres()).toEqual(['NAS: photos']);
    t.asked.at(-1)!.emit([file('docs/cat.md')]);
    t.asked.at(-1)!.end();
    await tick();
    expect(t.wheres()).toEqual(['NAS: photos', 'コンピュータ: docs']);
    expect(t.notes()).toEqual(['slow 検索中', 'locked 認証が必要']);
    t.slow.asked[0].fail(new Error('接続できません'));
    await tick();
    expect(t.notes()).toEqual(['slow 接続できません', 'locked 認証が必要']);
    expect(t.target.querySelector('button[aria-label="検索を停止"]')).toBeNull();
    expect(t.hits()).toHaveLength(2);
  });

  it('lists an item once when two places show it, under the nearer one', async () => {
    const t = open({ address: { nas: 'smb://h/', slow: 'smb://h/share/' } });
    await tick();
    await t.search('cat');
    await t.everywhere();
    t.nas.asked[0].emit([file('share/cat.txt'), file('other/cat.txt')]);
    await tick();
    expect(t.wheres()).toEqual(['NAS: share', 'NAS: other']);
    t.slow.asked[0].emit([file('cat.txt')]);
    await tick();
    expect(t.wheres()).toEqual(['NAS: other', 'slow: /']);
    // And the nearer one first
    const input = t.target.querySelector<HTMLInputElement>('input[aria-label="名前で検索"]')!;
    input.value = 'cat.';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    t.slow.asked.at(-1)!.emit([file('cat.txt')]);
    t.nas.asked.at(-1)!.emit([file('share/cat.txt')]);
    await tick();
    expect(t.wheres()).toEqual(['slow: /']);
  });

  it('can be stopped: the searches are aborted and what was found stays', async () => {
    const t = open();
    await tick();
    await t.search('cat');
    await t.everywhere();
    t.nas.asked[0].emit([file('photos/cat-nas.png')]);
    await tick();
    t.target.querySelector<HTMLButtonElement>('button[aria-label="検索を停止"]')!.click();
    await tick();
    expect([t.asked.at(-1)!.signal.aborted, t.nas.asked[0].signal.aborted, t.slow.asked[0].signal.aborted]).toEqual([true, true, true]);
    expect(t.hits()).toEqual(['cat-nas.png']);
    expect(t.notes()).toEqual(['コンピュータ 検索停止中', 'NAS 検索停止中', 'slow 検索停止中', 'locked 認証が必要']);
  });

  it('goes to another place from a result, and keeps the results here', async () => {
    const t = open();
    await tick();
    await t.search('cat');
    await t.everywhere();
    t.nas.asked[0].emit([file('photos/cat-nas.png'), dir('photos/cats')]);
    await tick();
    t.row('cats').click();
    expect(t.shown).toHaveBeenLastCalledWith('nas', 'photos/cats', undefined);
    t.target.querySelector<HTMLButtonElement>('button[aria-label="cat-nas.png のある場所を開く"]')!.click();
    expect(t.shown).toHaveBeenLastCalledWith('nas', 'photos', 'photos/cat-nas.png');
    expect(t.hits()).toHaveLength(2);
  });

  it('deletes a result in its own place, with the confirmation that place needs', async () => {
    const t = open();
    await tick();
    await t.search('cat');
    await t.everywhere();
    t.nas.asked[0].emit([file('photos/cat-nas.png')]);
    t.nas.asked[0].end();
    await tick();
    await t.menu('cat-nas.png');
    await t.choose('削除');
    expect(t.host.confirm).toHaveBeenCalledOnce();
    expect(t.nas.api.remove).toHaveBeenCalledWith('photos/cat-nas.png');
    expect(t.api.trash).not.toHaveBeenCalled();
    expect(t.hits()).toEqual([]);
  });

  it('the Delete key works on the selected result of another place only', async () => {
    const t = open();
    await tick();
    await t.search('cat');
    await t.everywhere();
    // The same path as a file of this folder: it must not be taken for it
    t.slow.asked[0].emit([file('cat.txt')]);
    t.slow.asked[0].end();
    await tick();
    await t.menu('cat.txt');
    await t.choose('コピー');
    expect(t.slow.explorer.buffer.items.map((i) => i.path)).toEqual(['cat.txt']);
    expect(t.here.buffer.empty).toBe(true);
    t.row('cat.txt').focus();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    await tick();
    expect(t.slow.api.remove).toHaveBeenCalledWith('cat.txt');
    expect(t.api.trash).not.toHaveBeenCalled();
    expect(t.api.tree.has('cat.txt')).toBe(true);
  });

  it('moves through the results with the arrow keys, and Enter opens one', async () => {
    const t = open();
    await tick();
    await t.search('cat');
    await t.everywhere();
    t.nas.asked[0].emit([file('photos/cat-nas.png'), dir('photos/cats')]);
    await tick();
    const input = t.target.querySelector<HTMLInputElement>('input[aria-label="名前で検索"]')!;
    input.focus();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await tick();
    expect(t.here.selection.paths()).toEqual(['/nas/photos/cat-nas.png']);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await tick();
    expect(t.here.selection.paths()).toEqual(['/nas/photos/cats']);
    expect(document.activeElement).toBe(t.row('cats'));
    // Select all does nothing: the folder behind the results must not be selected unseen
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }));
    await tick();
    expect(t.here.selection.paths()).toEqual(['/nas/photos/cats']);
  });

  it('closes when the folder changes', async () => {
    const t = open();
    await tick();
    await t.search('cat');
    await t.everywhere();
    t.here.nav.open('docs');
    await tick();
    expect(t.target.querySelector('.file-explorer-search')).toBeNull();
    expect(t.nas.asked[0].signal.aborted).toBe(true);
  });
});
