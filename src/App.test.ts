// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { FsEntry } from './lib/fs/types';

// 偽物のファイルの木は、OS のパスをキーにする。
const fake = vi.hoisted(() => {
  const tree = new Map<string, 'file' | 'dir'>();
  const calls: [string, unknown][] = [];
  /** openRequest は、権限の通知から開いたか */
  const android = { granted: true, openRequest: false, sd: false };
  /** What was last asked to be watched */
  const watching = { items: [] as { key: string; path: string }[], tell: (_key: string): void => {} };
  const parent = (p: string): string => p.slice(0, p.lastIndexOf('/')) || '/';
  const entry = (path: string): FsEntry => ({
    name: path.slice(path.lastIndexOf('/') + 1), path, kind: tree.get(path)!, size: tree.get(path) === 'dir' ? null : 4, modified: 1_700_000_000_000,
    hidden: path.slice(path.lastIndexOf('/') + 1).startsWith('.'), readonly: false, symlink: false,
  });
  const invoke = async (cmd: string, args?: Record<string, string>): Promise<unknown> => {
    calls.push([cmd, args]);
    switch (cmd) {
      case 'fs_start_dir': return '/home/me';
      case 'fs_places': return [{ kind: 'home', path: '/home/me', name: '' }, { kind: 'root', path: '/', name: '' }, ...(android.sd ? [{ kind: 'volume', path: '/storage/1234-ABCD', name: 'SD カード' }] : [])];
      case 'fs_list': {
        if (tree.get(args!.path) !== 'dir') throw { code: 'not_found', message: args!.path };
        return [...tree.keys()].filter((p) => p !== '/' && parent(p) === args!.path).map(entry);
      }
      case 'fs_mkdir': tree.set(args!.path, 'dir'); return entry(args!.path);
      case 'fs_trash': tree.delete(args!.path); return null;
      case 'fs_trash_many': {
        const paths = (args as unknown as { paths: string[] }).paths;
        for (const p of paths) tree.delete(p);
        return paths.map(() => null);
      }
      case 'fs_move': tree.set(args!.to, tree.get(args!.from)!); tree.delete(args!.from); return entry(args!.to);
      case 'fs_open': return null;
      case 'fs_search': {
        const { dir, text, onHits } = args as unknown as { dir: string; text: string; onHits: { onmessage: (b: FsEntry[]) => void } };
        onHits.onmessage([...tree.keys()].filter((p) => p.startsWith(dir + '/') && p.slice(p.lastIndexOf('/') + 1).toLowerCase().includes(text.toLowerCase())).map(entry));
        return { partial: null };
      }
      case 'fs_search_cancel': return true;
      case 'fs_watch': {
        const { items, onChange } = args as unknown as { items: { key: string; path: string }[]; onChange: { onmessage: (key: string) => void } };
        watching.items = items;
        watching.tell = (key) => onChange.onmessage(key);
        return null;
      }
      case 'plugin:fixplor-storage|check': return { granted: android.granted };
      case 'plugin:shizuku|check':
      case 'plugin:shizuku|watch': return { state: 'not_installed', manager: null, items: [{ id: 'all_files', ok: android.granted, error: null }] };
      case 'plugin:shizuku|take_open_request': {
        const permissions = android.openRequest;
        android.openRequest = false;
        return { permissions };
      }
      default: throw { code: 'unsupported', message: cmd };
    }
  };
  return { tree, calls, invoke, android, watching };
});
vi.mock('@tauri-apps/api/core', () => ({ Channel: class { onmessage: (b: unknown) => void = () => {}; }, invoke: fake.invoke, convertFileSrc: (p: string, proto = 'asset') => `${proto}://localhost/${encodeURIComponent(p)}` }));

import App from './App.svelte';
import { settings } from './lib/settings.svelte';
import { bookmarks } from './lib/bookmarks.svelte';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

let app: ReturnType<typeof mount> | undefined;
let target: HTMLElement;

beforeEach(() => {
  localStorage.clear();
  bookmarks.reload();
  settings.showHidden = false;
  settings.dirs = {};
  // 一覧の横のビュー（親フォルダ・プレビュー）は、読み込みの回数を数える試験のじゃまになるので、既定では出さない（試験で必要なときだけ出す）
  settings.views = { hidden: ['parents', 'preview'], swipe: 'places' };
  localStorage.clear();
  fake.calls.length = 0;
  fake.tree.clear();
  for (const [p, k] of [['/', 'dir'], ['/home', 'dir'], ['/home/me', 'dir'], ['/home/me/docs', 'dir'], ['/home/me/docs/in.txt', 'file'], ['/home/me/a.txt', 'file'], ['/home/me/.env', 'file']] as const) fake.tree.set(p, k);
  target = document.createElement('div');
  document.body.append(target);
});
afterEach(() => {
  if (app) void unmount(app);
  app = undefined;
  document.body.innerHTML = '';
});

const names = (): string[] => [...target.querySelectorAll('.file-explorer-name-text')].map((n) => n.textContent ?? '');
const called = (cmd: string): unknown[] => fake.calls.filter((c) => c[0] === cmd).map((c) => c[1]);
const button = (label: string): HTMLButtonElement => {
  const b = [...document.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.getAttribute('aria-label') === label || x.textContent?.trim() === label);
  if (!b) throw new Error(`ボタンがありません: ${label}`);
  return b;
};
const row = (name: string): HTMLElement => {
  const el = [...target.querySelectorAll<HTMLElement>('.file-explorer-name-text')].find((n) => n.textContent === name)?.closest<HTMLElement>('.file-explorer-item');
  if (!el) throw new Error(`項目がありません: ${name}`);
  return el;
};

describe('Fixplor の画面（このデバイスのファイル）', () => {
  it('watches the folders on screen and shows a change that is told; a folder that comes into view again is read again', async () => {
    app = mount(App, { target });
    await settle();
    await vi.waitFor(() => expect(fake.watching.items.map((i) => i.path)).toEqual(['/home/me']));
    fake.tree.set('/home/me/new.txt', 'file');
    fake.watching.tell(fake.watching.items[0].key);
    await settle();
    expect(names()).toContain('new.txt');
    row('docs').querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await settle();
    await vi.waitFor(() => expect(fake.watching.items.map((i) => i.path)).toEqual(['/home/me/docs']));
    // not watched while away from it
    fake.tree.set('/home/me/later.txt', 'file');
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(names()).toContain('later.txt');
  });

  it('ホームを開いて並べる。隠しファイルは出さない。パスは、いちばん上からのフォルダの名前', async () => {
    app = mount(App, { target });
    await settle();
    expect(called('fs_list')).toEqual([{ path: '/home/me' }]);
    expect(names()).toEqual(['docs', 'a.txt']);
    expect([...target.querySelectorAll('.file-explorer-crumb')].map((c) => c.textContent)).toEqual(['コンピュータ', 'home', 'me']);
    expect(target.querySelector('input[aria-label="場所"]')).toBeNull();
    expect([...target.querySelectorAll('.places .menu-item')].map((b) => b.textContent)).toEqual(['me', 'コンピュータ', 'ゴミ箱']);
  });

  describe('一覧の横のビュー（親フォルダ・プレビュー）', () => {
    const parentRows = (): string[] => [...target.querySelectorAll('.parent-view .mini-name')].map((n) => n.textContent ?? '');
    const current = (): string | undefined => target.querySelector('.parent-view [aria-current="true"] .mini-name')?.textContent ?? undefined;
    const arrow = async (key: string): Promise<void> => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      await settle();
    };

    it('親フォルダ: 親の中身を全部並べ、いま開いているフォルダを選んでいる背景にする。フォルダを押すとそこへ移る', async () => {
      settings.views = { hidden: ['preview'], swipe: 'places' };
      app = mount(App, { target });
      await settle();
      expect(parentRows()).toEqual(['me']);
      expect(current()).toBe('me');
      expect(target.querySelector('.side-pane[aria-label="親フォルダ"]')).not.toBeNull();
      expect(target.querySelector('.side-pane[aria-label="プレビュー"]')).toBeNull();
      // docs へ入ると、親は me（docs・a.txt。隠しファイルは出さない）
      row('docs').querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await settle();
      await vi.waitFor(() => expect(parentRows()).toEqual(['docs', 'a.txt']));
      expect(current()).toBe('docs');
      const prow = (name: string): HTMLButtonElement => [...target.querySelectorAll<HTMLButtonElement>('.parent-view .mini-row')].find((b) => b.textContent?.trim() === name)!;
      const selectedInMain = (): string[] => [...target.querySelectorAll('.file-explorer-item-selected .file-explorer-name-text')].map((n) => n.textContent ?? '');
      prow('a.txt').click();
      await settle();
      await vi.waitFor(() => expect(names()).toEqual(['docs', 'a.txt']));
      expect([...target.querySelectorAll('.file-explorer-crumb')].map((c) => c.textContent)).toEqual(['コンピュータ', 'home', 'me']);
      await vi.waitFor(() => expect(selectedInMain()).toEqual(['a.txt']));
      expect(document.activeElement).toBe(row('a.txt').querySelector('.file-explorer-row'));
      expect(row('a.txt').classList.contains('file-explorer-item-cursor')).toBe(true);
      // 親も一つ上がる。フォルダを押しても、中へは入らず、一覧にそのフォルダを見せる
      await vi.waitFor(() => expect(parentRows()).toEqual(['me']));
      prow('me').click();
      await settle();
      expect([...target.querySelectorAll('.file-explorer-crumb')].map((c) => c.textContent)).toEqual(['コンピュータ', 'home']);
      await vi.waitFor(() => expect(selectedInMain()).toEqual(['me']));
      expect(document.activeElement).toBe(row('me').querySelector('.file-explorer-row'));
      await vi.waitFor(() => expect(parentRows()).toEqual(['home', 'ゴミ箱']));
    });

    it('プレビュー: カーソルが無ければ何も出さない。フォルダは直下、テキストは先頭を色付きで、SVG は市松模様の上に', async () => {
      fake.tree.set('/home/me/logo.svg', 'file');
      fake.tree.set('/home/me/main.js', 'file');
      settings.views = { hidden: ['parents'], swipe: 'places' };
      const fetched: string[] = [];
      vi.stubGlobal('fetch', async (url: string) => {
        fetched.push(url);
        return new Response('const a = 1;\nconsole.log(a);\n');
      });
      try {
        app = mount(App, { target });
        await settle();
        const pane = (): HTMLElement => target.querySelector('.side-pane[aria-label="プレビュー"]')!;
        expect(pane()).not.toBeNull();
        expect(pane().querySelector('.preview-head')).toBeNull(); // 開いた直後はカーソルが無い
        await arrow('ArrowDown');
        expect(pane().querySelector('.preview-title')?.textContent).toBe('docs');
        await vi.waitFor(() => expect([...pane().querySelectorAll('.mini-name')].map((n) => n.textContent)).toEqual(['in.txt']));
        expect(names()).toEqual(['docs', 'a.txt', 'logo.svg', 'main.js']);
        await arrow('ArrowDown');
        await arrow('ArrowDown');
        expect(pane().querySelector('.preview-title')?.textContent).toBe('logo.svg');
        expect(pane().querySelector('img.preview-svg')).not.toBeNull();
        await arrow('ArrowDown');
        expect(pane().querySelector('.preview-title')?.textContent).toBe('main.js');
        await vi.waitFor(() => expect(pane().querySelector('.preview-code .hljs-keyword')?.textContent).toBe('const'));
        expect(fetched.some((u) => u.includes('main.js'))).toBe(true);
        expect(fetched.some((u) => u.includes('logo.svg'))).toBe(false); // 画像は、文字としては読まない
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('拡大表示を開くと、プレビューの欄の動画は停めて読み込みを手放す。閉じると再読み込みする', async () => {
      settings.views = { hidden: ['parents'], swipe: 'places' };
      vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
      fake.tree.delete('/home/me/docs');
      fake.tree.delete('/home/me/docs/in.txt');
      fake.tree.delete('/home/me/a.txt');
      fake.tree.set('/home/me/m.mp4', 'file');
      try {
        app = mount(App, { target });
        await settle();
        await arrow('ArrowDown');
        const paneVideo = () => target.querySelector<HTMLVideoElement>('.side-pane[aria-label="プレビュー"] video')!;
        const src = 'asset://localhost/' + encodeURIComponent('/home/me/m.mp4');
        await vi.waitFor(() => expect(paneVideo()?.getAttribute('src')).toBe(src));
        row('m.mp4').querySelector('.file-explorer-row, a, button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
        await settle();
        expect(document.querySelector('.lightbox video')!.getAttribute('src')).toBe(src);
        expect(paneVideo().getAttribute('src')).toBeNull();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await settle();
        expect(paneVideo().getAttribute('src')).toBe(src);
      } finally {
        vi.restoreAllMocks();
      }
    });

  });

  it('隠しファイルの切り替えは、読み直して反映し、次に開いたときも保存されている', async () => {
    app = mount(App, { target });
    await settle();
    button('メニュー').click();
    await settle();
    button('隠しファイルを表示').click();
    await settle();
    expect(names()).toEqual(['docs', '.env', 'a.txt']);
    expect(localStorage.getItem('fixplor.showHidden')).toBe('1');
  });

  it('F5 で、一覧を再読み込みする（メニューには、再読み込みの項目を置かない）', async () => {
    app = mount(App, { target });
    await settle();
    expect(called('fs_list')).toHaveLength(1);
    const ev = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
    window.dispatchEvent(ev);
    await settle();
    expect(ev.defaultPrevented).toBe(true);
    expect(called('fs_list')).toHaveLength(2);
    button('メニュー').click();
    await settle();
    expect([...target.querySelectorAll('[role="menuitem"], .menu-item')].some((b) => /再読み込み|読み直す/.test(b.textContent ?? ''))).toBe(false);
  });

  it('上のフォルダへ・戻る', async () => {
    app = mount(App, { target });
    await settle();
    button('上のフォルダへ').click();
    await settle();
    expect(names()).toEqual(['me']);
    button('戻る').click();
    await settle();
    expect(names()).toEqual(['docs', 'a.txt']);
  });

  it('Alt+← で戻る（Ctrl・Shift を一緒に押したときは、別の操作なので戻らない）', async () => {
    app = mount(App, { target });
    await settle();
    button('上のフォルダへ').click();
    await settle();
    expect(names()).toEqual(['me']);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, ctrlKey: true, bubbles: true }));
    await settle();
    expect(names()).toEqual(['me']);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }));
    await settle();
    expect(names()).toEqual(['docs', 'a.txt']);
  });

  it('画像は、Enter・ダブルクリックで OS のアプリで開く。Ctrl+Enter（プレビュー）で拡大表示（前後の画像へ移れる）。「保存」は既定のアプリで開く。Esc で閉じる。画像でないファイルは、拡大表示にしない', async () => {
    fake.tree.set('/home/me/p.png', 'file');
    fake.tree.set('/home/me/q.png', 'file');
    app = mount(App, { target });
    await settle();
    const open = (name: string): void => {
      row(name).querySelector('.file-explorer-row, a, button')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    };
    const preview = (name: string): void => {
      row(name).querySelector('.file-explorer-row, a, button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    };
    open('a.txt');
    await settle();
    expect(document.querySelector('.lightbox')).toBeNull();
    expect(called('fs_open')).toEqual([{ path: '/home/me/a.txt' }]);
    // 画像も、開くのは OS のアプリ
    open('p.png');
    await settle();
    expect(document.querySelector('.lightbox')).toBeNull();
    expect(called('fs_open').at(-1)).toEqual({ path: '/home/me/p.png' });
    // 拡大表示はプレビュー。txt もテキストビューアーで開き、Esc で閉じたときに一覧の選択を消さない
    preview('a.txt');
    await settle();
    expect(document.querySelector('.lightbox .text-viewer')).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle();
    expect(document.querySelector('.lightbox')).toBeNull();
    row('p.png').querySelector<HTMLElement>('.file-explorer-row, a, button')!.click();
    await settle();
    expect(row('p.png').classList.contains('file-explorer-item-selected')).toBe(true);
    preview('p.png');
    await settle();
    const view = document.querySelector('.lightbox')!;
    expect(view.classList.contains('lightbox-alpha')).toBe(true);
    expect(view.querySelector('img')!.getAttribute('src')).toBe('asset://localhost/' + encodeURIComponent('/home/me/p.png'));
    expect(view.querySelector('.lightbox-file-name')!.textContent).toBe('p.png');
    // 拡大表示中は、背面の一覧の Enter やアプリの Ctrl+J / Ctrl+W は動かさない。
    const opened = called('fs_open').length;
    row('p.png').querySelector('.file-explorer-row')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    for (const key of ['j', 'w']) window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(called('fs_open')).toHaveLength(opened);
    expect(document.querySelector('[aria-label="フォルダやファイルにジャンプ"], [aria-label="フォルダにジャンプ"]')).toBeNull();
    expect(document.querySelector('.lightbox-file-name')!.textContent).toBe('p.png');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    // 切り替えのアニメーションのあとで、次の画像になる
    await vi.waitFor(() => expect(document.querySelector('.lightbox-file-name')!.textContent).toBe('q.png'));
    // 保存 = 既定のアプリで開く
    const openButton = document.querySelector<HTMLElement>('.lightbox-download')!;
    expect(openButton.getAttribute('aria-label')).toBe('既定のアプリで開く');
    expect(openButton.querySelector('svg')!.classList.contains('lucide-external-link')).toBe(true);
    openButton.click();
    await settle();
    expect(called('fs_open').at(-1)).toEqual({ path: '/home/me/q.png' });
    expect(document.querySelector('.lightbox')).toBeNull();
    preview('p.png');
    await settle();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle();
    expect(document.querySelector('.lightbox')).toBeNull();
    expect(row('p.png').classList.contains('file-explorer-item-selected')).toBe(true);
  });

  it('動画は、プレビューで画像と同じ拡大表示に開く。Space は再生、再生できないときは既定のアプリで開く', async () => {
    // jsdom は再生できないので、呼び出しを差し替えて確認する
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    fake.tree.set('/home/me/m.mp4', 'file');
    app = mount(App, { target });
    await settle();
    row('m.mp4').querySelector('.file-explorer-row, a, button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    const video = document.querySelector<HTMLVideoElement>('.lightbox video')!;
    expect(video.getAttribute('src')).toBe('asset://localhost/' + encodeURIComponent('/home/me/m.mp4'));
    // Opening starts it, muted, once the metadata is there
    video.dispatchEvent(new Event('loadedmetadata'));
    expect(play).toHaveBeenCalledOnce();
    expect(video.muted).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    expect(play).toHaveBeenCalledTimes(2);
    video.dispatchEvent(new Event('error'));
    flushSync();
    button('既定のアプリで開く').click();
    await vi.waitFor(() => expect(called('fs_open')).toEqual([{ path: '/home/me/m.mp4' }]));
    await settle();
    expect(document.querySelector('.lightbox')).toBeNull();
    vi.restoreAllMocks();
  });

  it('無いフォルダは、無いと出す（落ちない）', async () => {
    app = mount(App, { target });
    await settle();
    // 開こうとしたフォルダが、そのあいだに消えていた
    fake.tree.delete('/home/me/docs');
    row('docs').querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await settle();
    expect(names()).toEqual([]);
    expect(target.querySelector('.file-explorer')!.textContent).toMatch(/見つかりません|ありません/);
  });

  it('ダブルクリック: フォルダは中へ、ファイルは OS の既定のアプリで開く', async () => {
    app = mount(App, { target });
    await settle();
    row('a.txt').querySelector('.file-explorer-row, a, button')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await settle();
    expect(called('fs_open')).toEqual([{ path: '/home/me/a.txt' }]);
    row('docs').querySelector('.file-explorer-row, a, button')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await settle();
    expect(names()).toEqual(['in.txt']);
  });

  it('選んで削除: 確認なしで OS のゴミ箱へ。「取り消す」は出さない（ここからは戻せない）', async () => {
    app = mount(App, { target });
    await settle();
    row('a.txt').querySelector<HTMLElement>('.file-explorer-row, a, button')!.click();
    await settle();
    button('削除').click();
    await settle();
    // ゴミ箱へ移すだけなので、確認は出ない
    expect(document.querySelector('.modal')).toBeNull();
    expect(called('fs_trash')).toEqual([{ path: '/home/me/a.txt' }]);
    expect(names()).toEqual(['docs']);
    const toast = document.querySelector('.toast')!;
    expect(toast.textContent).toContain('1 件をゴミ箱に移しました');
    expect(toast.querySelector('.toast-action')).toBeNull();
    toast.querySelector<HTMLButtonElement>('button[aria-label="閉じる"]')!.click();
    await settle();
    expect(document.querySelector('.toast')).toBeNull();
  });
});

describe('検索（このデバイス）', () => {
  it('虫めがねから、サブフォルダも探せる。見つかった項目の「場所を開く」で、そのフォルダへ移って項目を選ぶ', async () => {
    app = mount(App, { target });
    await settle();
    button('検索').click();
    await settle();
    const box = target.querySelector<HTMLInputElement>('.file-explorer-search-sub input')!;
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    const input = target.querySelector<HTMLInputElement>('input[aria-label="名前で検索"]')!;
    input.value = 'IN';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 120));
      flushSync();
    }
    expect(called('fs_search')).toEqual([expect.objectContaining({ dir: '/home/me', text: 'IN', showHidden: false })]);
    expect([...target.querySelectorAll('.file-explorer-hit-name')].map((n) => n.textContent)).toEqual(['in.txt']);
    button('in.txt のある場所を開く').click();
    await settle();
    expect([...target.querySelectorAll('.file-explorer-crumb')].map((c) => c.textContent)).toEqual(['コンピュータ', 'home', 'me', 'docs']);
    expect(row('in.txt').querySelector('[aria-pressed="true"]')).not.toBeNull();
  });
});

describe('default view', () => {
  beforeEach(() => (settings.defaultView = 'details'));
  afterEach(() => (settings.defaultView = 'details'));

  const shownView = (): string | undefined => target.querySelector('.file-explorer-list')?.className.match(/file-explorer-view-(\w+)/)?.[1];
  const openDocs = async (): Promise<void> => {
    row('docs').querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await settle();
  };
  const up = async (): Promise<void> => {
    button('上のフォルダへ').click();
    await settle();
  };

  it('applies the setting to folders with no chosen view and keeps a view chosen in the menu', async () => {
    app = mount(App, { target });
    await settle();
    expect(shownView()).toBe('details');

    target.querySelector<HTMLElement>('.about-row')!.click();
    await settle();
    const select = target.querySelector<HTMLSelectElement>('.settings-default-view select')!;
    expect([...select.options].map((o) => o.textContent)).toEqual(['詳細', 'アイコン']);
    expect(select.value).toBe('details');
    select.value = 'grid';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(localStorage.getItem('fixplor.defaultView')).toBe('grid');

    target.querySelector<HTMLElement>('.tabs .tab .tab-main')!.click();
    await settle();
    expect(shownView()).toBe('grid');

    await openDocs();
    expect(shownView()).toBe('grid');
    // the list's menu button, not the 「メニュー」 row of the settings screen
    target.querySelector<HTMLButtonElement>('.file-explorer button[aria-label="メニュー"]')!.click();
    await settle();
    [...document.querySelectorAll<HTMLButtonElement>('.file-explorer-menu .menu-item')].find((b) => b.textContent?.trim() === '詳細')!.click();
    await settle();
    expect(shownView()).toBe('details');
    await up();
    expect(shownView()).toBe('grid');

    settings.defaultView = 'details';
    await settle();
    expect(shownView()).toBe('details');
    settings.defaultView = 'grid';
    await settle();
    await openDocs();
    expect(shownView()).toBe('details');
  });

  it('shows folders that a released version stored as details in the default view, keeping their order', async () => {
    fake.tree.set('/home/me/b.txt', 'file');
    // what a released version stored after only the order was changed in the top folder
    settings.dirs = { '': { view: 'details', sortKey: 'name', sortOrder: 'desc' } };
    settings.defaultView = 'grid';
    app = mount(App, { target });
    await settle();
    expect(shownView()).toBe('grid');
    expect(names()).toEqual(['docs', 'b.txt', 'a.txt']);
  });

  it('can also be changed from the command palette', async () => {
    app = mount(App, { target });
    await settle();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await settle();
    const names = [...document.querySelectorAll<HTMLElement>('.command-palette-name')];
    expect(names.map((n) => n.textContent).filter((n) => n?.startsWith('既定の表示'))).toEqual(['既定の表示: 詳細', '既定の表示: アイコン']);
    names.find((n) => n.textContent === '既定の表示: アイコン')!.closest('button')!.click();
    await settle();
    expect(settings.defaultView).toBe('grid');
    expect(shownView()).toBe('grid');
  });
});

describe('Android の権限の不足', () => {
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).__APP_PLATFORM__ = { os: 'android', desktop: false, android: true, capabilities: null };
    fake.android.granted = false;
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__APP_PLATFORM__;
    fake.android.granted = true;
  });
  const permissionRows = (): string[] => [...target.querySelectorAll('.settings-permissions .setting-row-name')].map((n) => n.textContent?.trim() ?? '');

  it('場所の欄の印から、設定の権限の行が開く', async () => {
    app = mount(App, { target });
    await settle();
    expect(target.querySelector('.about-row .alert-dot')).not.toBeNull();
    target.querySelector<HTMLButtonElement>('.about-row')!.click();
    await settle();
    expect(permissionRows()).toEqual(['Android の権限', 'すべてのファイルへのアクセス']);
  });

  it('権限の通知から開くと、設定のタブの権限の行が開く', async () => {
    fake.android.openRequest = true;
    app = mount(App, { target });
    await settle();
    expect(permissionRows()).toEqual(['Android の権限', 'すべてのファイルへのアクセス']);
  });

  it('設定のタブがあってほかのタブを見ているときも、通知から戻ると設定のタブに移る', async () => {
    app = mount(App, { target });
    await settle();
    target.querySelector<HTMLButtonElement>('.about-row')!.click();
    await settle();
    const tab = (i: number): HTMLElement => target.querySelectorAll<HTMLElement>('[role="tab"]')[i];
    tab(0).click();
    await settle();
    expect(tab(0).getAttribute('aria-selected')).toBe('true');
    fake.android.openRequest = true;
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(tab(1).getAttribute('aria-selected')).toBe('true');
  });

  const saveTabs = (dirs: string[]): void => localStorage.setItem('fixplor.tabs', JSON.stringify({ v: 1, active: 0, tabs: dirs.map((dir) => ({ place: 'local', dir })) }));
  const tabs = (): HTMLElement[] => [...target.querySelectorAll<HTMLElement>('[role="tab"]')];

  it('タブが 100 個あっても、権限の印と通知のどちらからも、設定のタブが開く', async () => {
    saveTabs(Array.from({ length: 100 }, () => ''));
    fake.android.openRequest = true;
    app = mount(App, { target });
    await settle();
    expect(tabs()).toHaveLength(101);
    expect(tabs()[1].getAttribute('aria-selected')).toBe('true');
    expect(permissionRows()).toEqual(['Android の権限', 'すべてのファイルへのアクセス']);
    button('「設定」のタブを閉じる').click();
    await settle();
    expect(tabs()).toHaveLength(100);
    target.querySelector<HTMLButtonElement>('.about-row')!.click();
    await settle();
    expect(tabs()).toHaveLength(101);
    expect(permissionRows()).toEqual(['Android の権限', 'すべてのファイルへのアクセス']);
  });

  it('許可されたとき、見ていないタブはまとめて読み直さず、見たときに読み直す', async () => {
    for (const d of ['a', 'b', 'c']) fake.tree.set(`/storage/emulated/0/${d}`, 'dir');
    saveTabs(['a', 'b', 'c']);
    const listed = (): string[] => called('fs_list').map((a) => (a as { path: string }).path).filter((p) => /\/[abc]$/.test(p));
    app = mount(App, { target });
    await settle();
    for (const i of [1, 2]) {
      tabs()[i].click();
      await settle();
    }
    fake.calls.length = 0;
    fake.android.granted = true;
    window.dispatchEvent(new Event('focus'));
    await settle();
    // the open one is also read again because the app came back to the front
    expect([...new Set(listed())]).toEqual(['/storage/emulated/0/c']);
    fake.calls.length = 0;
    tabs()[0].click();
    await settle();
    expect(listed()).toEqual(['/storage/emulated/0/a']);
  });
});

describe('Android の SD カードの行', () => {
  beforeEach(() => {
    (window as unknown as Record<string, unknown>).__APP_PLATFORM__ = { os: 'android', desktop: false, android: true, capabilities: null };
    fake.android.sd = true;
    for (const d of ['/storage/1234-ABCD', '/storage/1234-ABCD/DCIM']) fake.tree.set(d, 'dir');
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__APP_PLATFORM__;
    fake.android.sd = false;
  });

  it('SD カードの中のフォルダから押すと、いちばん上へ移る', async () => {
    app = mount(App, { target });
    await settle();
    button('SD カード').click();
    await settle();
    row('DCIM').querySelector<HTMLElement>('.file-explorer-row')!.click();
    await settle();
    expect(names()).toEqual([]);
    button('SD カード').click();
    await settle();
    expect(names()).toEqual(['DCIM']);
  });
});

describe('場所の欄（Android の狭い画面のドロワー）', () => {
  const platform = (android: boolean): void => {
    (window as unknown as Record<string, unknown>).__APP_PLATFORM__ = { os: android ? 'android' : 'linux', desktop: !android, android, capabilities: null };
  };
  beforeEach(() => platform(true));
  const setNarrow = (narrow: boolean): void => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (q: string) => ({ matches: narrow, media: q, addEventListener() {}, removeEventListener() {} }),
    });
  };
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).matchMedia;
    delete (window as unknown as Record<string, unknown>).__APP_PLATFORM__;
  });

  const swipe = (from: [number, number], to: [number, number], at: Element = target): void => {
    const touch = (type: string, [x, y]: [number, number]): void => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'touches', { value: type === 'touchend' ? [] : [{ clientX: x, clientY: y }] });
      at.dispatchEvent(ev);
    };
    touch('touchstart', from);
    for (let i = 1; i <= 4; i++) touch('touchmove', [from[0] + ((to[0] - from[0]) * i) / 4, from[1] + ((to[1] - from[1]) * i) / 4]);
    touch('touchend', to);
  };
  const nav = (): HTMLElement => target.querySelector<HTMLElement>('nav.places')!;
  const isOpen = (): boolean => nav().classList.contains('places-open');

  // 引き出しを閉じるのと、フォルダを移るのが同じ更新になっても、「戻る」の層を失わない
  it('欄の項目を押して同じ置き場所の中を移ったあとも、「戻る」で前のフォルダへ戻れる', async () => {
    for (const d of ['/storage/emulated/0', '/storage/emulated/0/pics', '/storage/emulated/0/pics/2026']) fake.tree.set(d, 'dir');
    bookmarks.add('local', '', '内部ストレージ');
    setNarrow(true);
    app = mount(App, { target });
    await settle();
    for (const name of ['pics', '2026']) {
      row(name).querySelector<HTMLElement>('.file-explorer-row')!.click();
      await settle();
    }
    const here = (): string => [...target.querySelectorAll('.file-explorer-crumb')].map((c) => c.textContent?.trim()).join('/');
    const inside = here();
    swipe([40, 300], [220, 310]);
    await settle();
    button('内部ストレージ').click();
    await settle();
    expect(isOpen()).toBe(false);
    expect(here()).not.toBe(inside);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }));
    await settle();
    expect(here()).toBe(inside);
  });

  it('右へスワイプすると場所の欄が出る（バージョンの行も入っている）。左へスワイプすると閉じる', async () => {
    setNarrow(true);
    app = mount(App, { target });
    await settle();
    expect(isOpen()).toBe(false);
    swipe([40, 300], [220, 310]);
    flushSync();
    expect(isOpen()).toBe(true);
    expect(nav().querySelector('.about-row')).not.toBeNull();
    expect(target.querySelector('.nav-scrim-open')).not.toBeNull();
    swipe([220, 300], [40, 305], nav());
    flushSync();
    expect(isOpen()).toBe(false);
  });

  it('欄は上のバーの下に出る。開いたまま上のバーの「戻る」を押すと、欄を閉じるだけで、フォルダは移らない', async () => {
    for (const d of ['/storage/emulated/0', '/storage/emulated/0/pics']) fake.tree.set(d, 'dir');
    setNarrow(true);
    app = mount(App, { target });
    await settle();
    row('pics').querySelector<HTMLElement>('.file-explorer-row')!.click();
    await settle();
    const here = (): string => [...target.querySelectorAll('.file-explorer-crumb')].map((c) => c.textContent?.trim()).join('/');
    const inside = here();
    swipe([40, 300], [220, 310]);
    await settle();
    expect(isOpen()).toBe(true);
    target.querySelector<HTMLButtonElement>('.file-explorer-bar button[aria-label="戻る"]')!.click();
    await settle();
    expect(isOpen()).toBe(false);
    expect(here()).toBe(inside);
    target.querySelector<HTMLButtonElement>('.file-explorer-bar button[aria-label="戻る"]')!.click();
    await settle();
    expect(here()).not.toBe(inside);
  });

  it('欄の「ジャンプ」から開いた画面は、「戻る」で閉じるだけで、フォルダは移らない', async () => {
    for (const d of ['/storage/emulated/0', '/storage/emulated/0/pics']) fake.tree.set(d, 'dir');
    setNarrow(true);
    app = mount(App, { target });
    await settle();
    row('pics').querySelector<HTMLElement>('.file-explorer-row')!.click();
    await settle();
    const here = (): string => [...target.querySelectorAll('.file-explorer-crumb')].map((c) => c.textContent?.trim()).join('/');
    const inside = here();
    const dialog = () => document.querySelector('input[aria-label="フォルダやファイルにジャンプ"]');
    swipe([40, 300], [220, 310]);
    await settle();
    button('ジャンプ').click();
    await settle();
    expect(isOpen()).toBe(false);
    expect(dialog()).not.toBeNull();
    target.querySelector<HTMLButtonElement>('.file-explorer-bar button[aria-label="戻る"]')!.click();
    await settle();
    expect(dialog()).toBeNull();
    expect(here()).toBe(inside);
  });

  it('デスクトップは、狭くても、スワイプで出す引き出しにしない（場所の欄は、いつもの場所に見えている）', async () => {
    platform(false);
    setNarrow(true);
    app = mount(App, { target });
    await settle();
    expect(target.querySelector('.app')!.classList.contains('app-android')).toBe(false);
    swipe([40, 300], [220, 310]);
    flushSync();
    expect(isOpen()).toBe(false);
  });

  it('設定の画面では、スワイプしても何も開かない（場所の欄も、暗い幕も無い。幕だけ残って操作できなくならない）。開いたまま設定へ移っても閉じる', async () => {
    setNarrow(true);
    app = mount(App, { target });
    await settle();
    swipe([40, 300], [220, 310]);
    await settle();
    expect(isOpen()).toBe(true);
    nav().querySelector<HTMLButtonElement>('.about-row')!.click();
    await settle();
    expect(target.querySelector('nav.places')).toBeNull();
    expect(target.querySelector('.nav-scrim')).toBeNull();
    swipe([40, 300], [220, 310]);
    await settle();
    expect(target.querySelector('nav.places')).toBeNull();
    expect(target.querySelector('.nav-scrim')).toBeNull();
  });

  it('縦のスワイプ・短い動きでは出ない。広い画面（場所の欄がいつも見える）でも出さない', async () => {
    setNarrow(true);
    app = mount(App, { target });
    await settle();
    swipe([100, 100], [140, 400]);
    swipe([100, 300], [130, 300]);
    flushSync();
    expect(isOpen()).toBe(false);
    setNarrow(false);
    swipe([40, 300], [220, 310]);
    flushSync();
    expect(isOpen()).toBe(false);
  });

  it('横にスクロールしている一覧の上のスワイプは、その一覧のスクロール（場所の欄を出さない）', async () => {
    setNarrow(true);
    app = mount(App, { target });
    await settle();
    const body = target.querySelector<HTMLElement>('.file-explorer-body')!;
    body.style.overflowX = 'auto';
    Object.defineProperty(body, 'scrollLeft', { value: 80, configurable: true });
    swipe([40, 300], [220, 310], body);
    flushSync();
    expect(isOpen()).toBe(false);
  });

  it('少しだけ横にずれた一覧を指で戻すスワイプは、途中で左端に着いても、場所の欄を出さない', async () => {
    setNarrow(true);
    app = mount(App, { target });
    await settle();
    const body = target.querySelector<HTMLElement>('.file-explorer-body')!;
    body.style.overflowX = 'auto';
    // 触れたときは 30。指に付いて、すぐ 0 になる（一覧のスクロール）
    let reads = 0;
    Object.defineProperty(body, 'scrollLeft', { get: () => (reads++ === 0 ? 30 : 0), set: () => {}, configurable: true });
    swipe([40, 300], [220, 310], body);
    flushSync();
    expect(isOpen()).toBe(false);
  });

  it('外側（暗くした部分）を押す・戻る・場所の欄の行を押す、のどれでも閉じる', async () => {
    setNarrow(true);
    app = mount(App, { target });
    await settle();
    const open = async (): Promise<void> => {
      swipe([40, 300], [220, 310]);
      await settle();
      expect(isOpen()).toBe(true);
    };
    await open();
    target.querySelector<HTMLElement>('.nav-scrim')!.click();
    await settle();
    expect(isOpen()).toBe(false);
    await open();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true }));
    await settle();
    expect(isOpen()).toBe(false);
    await open();
    nav().querySelector<HTMLElement>('.places-title')!.click(); // この試験のデバイスには場所の項目が無いので、見出しを押す
    await settle();
    expect(isOpen()).toBe(false);
    await open();
    nav().querySelector<HTMLButtonElement>('.about-row')!.click(); // 設定の画面では、場所の欄は出さない
    await settle();
    expect(target.querySelector('nav.places')).toBeNull();
  });
});
