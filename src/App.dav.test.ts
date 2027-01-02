// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

// アプリ全体に、ネットワークの置き場所（WebDAV）を足して動かす。Rust の代わりの偽物の上で、
// このデバイスの置き場所（ホームだけ）と、追加した WebDAV（メモリの中の木）を同時に持つ。
const fake = vi.hoisted(() => {
  const dav = new Map<string, { kind: 'file' | 'dir'; etag: string }>();
  const calls: [string, unknown, Record<string, string> | undefined][] = [];
  // What Pinohub says (null: no answer yet), the listeners of its changes, and how often it was opened
  const pinohub = { server: null as null | Record<string, unknown>, listeners: [] as ((s: never) => void)[], opened: 0 };
  const state = { offline: false, auth: false, credFail: false, cert: null as { fingerprint: string; not_after: string | null } | null, probeFail: false, smbFail: false, mounts: [] as { path: string }[] };
  const pins = new Map<string, { base: string; fingerprint: string }>();
  const creds = new Map<string, { user: string; base: string; password?: string; key?: string | null }>();
  const rawOf = (path: string) => ({
    name: path.slice(path.lastIndexOf('/') + 1), path, kind: dav.get(path)!.kind, size: dav.get(path)!.kind === 'dir' ? null : 4,
    modified: 1_700_000_000_000, hidden: false, mime: null, etag: dav.get(path)!.etag,
  });
  const parent = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  // Rust のインデックスの代わり: 検索対象の場所は、WebDAV の偽物の木をそのまま持っている
  let indexed: { id: string }[] = [];
  type Search = { words: string[]; dirsOnly: boolean; places: { id: string; label: string }[]; exclude: [string, string][] };
  const search = ({ words, dirsOnly, places, exclude }: Search) => places
    .filter((p) => indexed.some((t) => t.id === p.id))
    .flatMap((p) => [...dav].flatMap(([path, { kind }]) => {
      const file = kind === 'file';
      const text = `${p.label}: ${path}`.toLowerCase();
      const left = file ? dirsOnly : exclude.some(([place, dir]) => place === p.id && dir === path);
      return left || !words.every((w) => text.includes(w)) ? [] : [{ place: p.id, path, file, score: 0 }];
    }));
  const invoke = async (cmd: string, args?: Record<string, string>, opt?: { headers?: Record<string, string> }): Promise<unknown> => {
    calls.push([cmd, args, opt?.headers]);
    switch (cmd) {
      case 'fs_start_dir': return '/home/me';
      case 'fs_jump_search': {
        const { req: { items } } = args as unknown as { req: { items: { key: string }[] } };
        return { index: { state: 'ready', count: 0 }, hits: items.map((e) => ({ key: e.key, path: '', score: 0 })) };
      }
      case 'fs_search_cancel': return false;
      case 'network_index_sync':
        indexed = (args as unknown as { targets: { id: string }[] }).targets;
        return { building: false, partial: [] };
      case 'network_index_refresh':
      case 'network_index_suspend':
      case 'network_index_forget':
      case 'network_index_unshare': return null;
      case 'network_jump_search': return { hits: search((args as unknown as { req: Search }).req), more: false };
      case 'network_mounts': return state.mounts;
      case 'fs_places': return [{ kind: 'home', path: '/home/me', name: '' }];
      case 'fs_list': return [{ name: 'local.txt', path: '/home/me/local.txt', kind: 'file', size: 1, modified: 0, hidden: false, readonly: false, symlink: false }];
      case 'dav_cred_info':
        if (state.credFail) throw { code: 'keychain', message: 'キーチェーンが使えません: 試験' };
        return creds.get(args!.place) ?? null;
      case 'dav_cred_set':
        if (state.credFail) throw { code: 'keychain', message: 'キーチェーンが使えません: 試験' };
        creds.set(args!.place, { user: args!.user, base: args!.base, password: args!.password, key: args!.key });
        return null;
      case 'dav_cred_clear': creds.delete(args!.place); return null;
      case 'dav_cred_all':
        if (state.credFail) throw { code: 'keychain', message: 'キーチェーンが使えません: 試験' };
        return (args!.places as unknown as string[]).flatMap((id) => {
          const c = creds.get(id);
          return c ? [{ place: id, base: c.base, user: c.user, password: c.password ?? '', key: c.key ?? null }] : [];
        });
      case 'dav_pin_info': return pins.get(args!.place) ?? null;
      case 'dav_pin_set': pins.set(args!.place, { base: args!.base, fingerprint: args!.fingerprint }); return null;
      case 'dav_pin_clear': pins.delete(args!.place); return null;
      case 'dav_cert_probe':
        if (state.probeFail) throw { code: 'offline', message: '接続できません: connection refused' };
        return state.cert ? { trusted: false, ...state.cert } : { trusted: true, fingerprint: null, not_after: null };
      case 'dav_list': {
        // 自己署名のサーバー: 固定が無ければ tls、固定が違えば cert_changed
        if (state.cert) {
          const pin = pins.get(args!.place);
          if (!pin || pin.base !== args!.base) throw { code: 'tls', message: 'このサーバーの証明書をまだ信頼していないため、接続していません。' };
          if (pin.fingerprint !== state.cert.fingerprint) throw { code: 'cert_changed', message: '証明書が変わりました' };
        }
        if (state.auth) throw { code: 'auth', message: 'サーバーが 401 を返しました' };
        if (state.offline) throw { code: 'offline', message: '接続できません: connection refused' };
        return [...dav.keys()].filter((p) => parent(p) === args!.path && p !== '').map(rawOf);
      }
      case 'smbnet_list': {
        if (state.smbFail) throw { code: 'auth', message: '共有にログインできませんでした' };
        // Pinohub Share は、WebDAV の偽物と同じ木を見せる
        if (String(args!.base).endsWith('/pinohub-share/')) return [...dav.keys()].filter((p) => parent(p) === args!.path && p !== '').map(rawOf);
        const share = (name: string) => ({ name, path: name, kind: 'dir', size: null, modified: 0, hidden: false, mime: null, etag: null });
        if (args!.path === '') return [share('public')];
        return args!.path === 'public' && dav.has('public/indexed.txt') ? [rawOf('public/indexed.txt')] : [];
      }
      case 'dav_download': return `/tmp/${args!.path}`;
    case 'edits_open': return `/tmp/${args!.path}`;
      case 'fs_open': return null;
      case 'dav_remove': dav.delete(args!.path); return null;
      case 'net_get_local': {
        const { dest } = args as unknown as { dest: string };
        return { name: dest.slice(dest.lastIndexOf('/') + 1), path: dest, kind: 'file', size: 4, modified: 0, hidden: false, readonly: false, symlink: false };
      }
      case 'fs_write': {
        const path = decodeURIComponent(opt!.headers!['x-path']);
        return { name: path.slice(path.lastIndexOf('/') + 1), path, kind: 'file', size: 4, modified: 0, hidden: false, readonly: false, symlink: false };
      }
      case 'dav_cancel': return false;
      default: throw { code: 'unsupported', message: cmd };
    }
  };
  return { dav, calls, state, creds, pins, pinohub, invoke };
});
vi.mock('@3pino/app-kit-web/pinohub', async (orig) => ({
  ...(await orig<typeof import('@3pino/app-kit-web/pinohub')>()),
  watchPinohubServer: (onChange: (s: never) => void) => {
    fake.pinohub.listeners.push(onChange);
    if (fake.pinohub.server) queueMicrotask(() => onChange(fake.pinohub.server as never));
    return { refresh: async () => {}, stop: () => {} };
  },
  openPinohub: async () => void fake.pinohub.opened++,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: fake.invoke, convertFileSrc: (p: string, proto = 'asset') => `${proto}://localhost/${encodeURIComponent(p)}` }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));

import App from './App.svelte';
import { places } from './lib/places.svelte';
import { bookmarks } from './lib/bookmarks.svelte';
import { settings } from './lib/settings.svelte';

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
  for (const p of [...places.list]) places.remove(p.id);
  settings.showHidden = false;
  settings.networkRebuild = 'on';
  settings.dirs = {};
  localStorage.clear();
  fake.calls.length = 0;
  fake.pinohub.server = null;
  fake.pinohub.listeners.length = 0;
  fake.pinohub.opened = 0;
  fake.state.offline = false;
  fake.state.auth = false;
  fake.state.credFail = false;
  fake.creds.clear();
  fake.pins.clear();
  fake.state.cert = null;
  fake.state.probeFail = false;
  fake.state.smbFail = false;
  fake.state.mounts = [];
  fake.dav.clear();
  for (const [p, k] of [['docs', 'dir'], ['docs/in.txt', 'file'], ['a.txt', 'file']] as const) fake.dav.set(p, { kind: k, etag: `e-${p}` });
  target = document.createElement('div');
  document.body.append(target);
});
afterEach(() => {
  if (app) void unmount(app);
  app = undefined;
  document.body.innerHTML = '';
});

const called = (cmd: string): unknown[] => fake.calls.filter((c) => c[0] === cmd).map((c) => c[1]);
const names = (): string[] => [...target.querySelectorAll('.file-explorer-name-text')].map((n) => n.textContent ?? '');
const button = (label: string): HTMLButtonElement => {
  const b = [...document.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.getAttribute('aria-label') === label || x.textContent?.trim() === label);
  if (!b) throw new Error(`ボタンがありません: ${label}`);
  return b;
};
const type = (id: string, value: string): void => {
  const input = document.getElementById(id) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
const submit = (): void => {
  document.querySelector<HTMLFormElement>('.modal form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  flushSync();
};
// The bookmarks and drives (the trash row at the end is not a saved place)
const sideNames = (): string[] => [...target.querySelectorAll('.places .places-section:not(.places-trash) .menu-item')].map((b) => b.textContent?.replace('!', '').trim() ?? '');
const key = (k: string, ctrlKey = false) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k, ctrlKey, bubbles: true, cancelable: true }));
const openJump = () => key('j', true);
const DISNANS = 'http://100.1.2.3:8100/disnans';
/** What `plugin:pinohub|server` returns */
const server = (phase: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  phase, installed: true, denied: false, v: 1, url: 'http://100.1.2.3:8100', login: '', state: '', error: '', version: '0.3.16', tailnet: 'running', serverPeer: 'online', problem: '', overridden: false, ...over,
});
const tell = (s: Record<string, unknown>): void => {
  fake.pinohub.server = s;
  for (const listener of fake.pinohub.listeners) listener(s as never);
  flushSync();
};
const query = (text: string) => {
  const input = document.querySelector<HTMLInputElement>('input[aria-label="フォルダやファイルにジャンプ"]')!;
  input.value = text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return input;
};

async function addPlace(name = '自宅', url = 'https://nas.example/dav'): Promise<void> {
  button('ネットワークの場所を追加').click();
  await settle();
  type('place-url', url);
  type('place-name', name);
  await settle();
  submit();
  await settle();
}

describe('ネットワークの場所（WebDAV）', () => {
  it('追加すると、左の一覧に出て、すぐ開く。一覧は Rust の dav_list から', async () => {
    app = mount(App, { target });
    await settle();
    await addPlace();
    expect(sideNames()).toEqual(['me', '自宅']);
    expect(called('dav_list')).toEqual([{ place: places.list[0].id, base: 'https://nas.example/dav/', path: '' }]);
    expect(called('dav_cred_set')).toEqual([]);
    expect(names()).toEqual(['docs', 'a.txt']);
    // 保存するのは名前と URL だけ
    expect(JSON.parse(localStorage.getItem('fixplor.places')!)).toEqual([{ id: places.list[0].id, name: '自宅', url: 'https://nas.example/dav/' }]);
  });

  it('割り当てドライブとマウントの中も探し、このデバイスのフォルダとして開く', async () => {
    fake.state.mounts = [{ path: '/mnt/nas' }];
    fake.dav.set('reports', { kind: 'dir', etag: 'folder' });
    fake.dav.set('reports/q1.txt', { kind: 'file', etag: 'file' });
    app = mount(App, { target });
    await settle();
    openJump();
    await settle();
    const input = query('q1');
    await vi.waitFor(() => expect(document.querySelector('.bookmark-search-list')?.textContent).toContain('q1.txt'));
    expect(called('network_index_sync').at(-1)).toMatchObject({ targets: [{ id: 'mount:/mnt/nas', url: '/mnt/nas', held: false, share: null }] });
    expect(called('network_jump_search').at(-1)).toMatchObject({ req: { places: [{ id: 'mount:/mnt/nas', label: '/mnt/nas' }] } });
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    expect(called('fs_list')).toContainEqual(expect.objectContaining({ path: '/mnt/nas/reports' }));
  });

  it('編集で検索対象から外した場所の他は、訪れていないフォルダを Ctrl+J で開ける', async () => {
    places.add('自宅', 'https://nas.example/dav/');
    places.add('職場', 'https://work.example/dav/');
    fake.dav.set('docs/project', { kind: 'dir', etag: 'folder' });
    fake.dav.set('docs/project/found.txt', { kind: 'file', etag: 'file' });
    app = mount(App, { target });
    await settle();
    button('「職場」を編集').click();
    await settle();
    const opt = document.querySelector<HTMLInputElement>('.place-index input')!;
    expect(opt.checked).toBe(true);
    opt.click();
    submit();
    await settle();
    // 外したことは、再起動の後も残る
    places.reload();
    expect(places.list.map((p) => p.jumpIndex)).toEqual([undefined, false]);
    expect(called('dav_list')).toEqual([]);

    openJump();
    await settle();
    const input = query('pro');
    await vi.waitFor(() => expect(document.querySelector('.bookmark-search-list')?.textContent).toContain('自宅: docs/project'));
    expect(called('network_index_sync').at(-1)).toEqual({ targets: [{ id: places.list[0].id, url: places.list[0].url, held: false, share: null }], config: { server: null, rebuild: 'on' } });
    expect(called('network_index_refresh')).toContainEqual({ place: null });
    expect(called('network_jump_search').at(-1)).toMatchObject({ req: { words: ['pro'], places: [{ id: places.list[0].id, label: '自宅' }] } });
    query('project');
    await settle();
    expect(called('dav_list')).toEqual([]);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    expect(called('dav_list')).toContainEqual({ place: places.list[0].id, base: places.list[0].url, path: 'docs/project' });
    // PC では、場所を開いたときにも見直す
    expect(called('network_index_refresh')).toContainEqual({ place: places.list[0].id });
    expect(names()).toEqual(['found.txt']);
    openJump();
    await settle();
    const file = query('found.txt');
    await settle();
    expect(document.querySelector('.bookmark-search-name')?.textContent).toBe('found.txt');
    file.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    expect(target.querySelector('[data-path="docs/project/found.txt"].file-explorer-item-selected')).not.toBeNull();
    expect(called('dav_download')).toEqual([]);
  });

  it('正しくない URL は、理由を出して、保存しない', async () => {
    app = mount(App, { target });
    await settle();
    button('ネットワークの場所を追加').click();
    await settle();
    type('place-url', 'gopher://nas.example/');
    submit();
    await settle();
    expect(document.querySelector('.place-error')!.textContent).toContain('対応していない URL');
    expect(places.list).toEqual([]);
    expect(document.querySelector('.modal')).not.toBeNull();
  });

  it('次に開いたとき、保存した場所が一覧に出る（開くまでは、つながない）', async () => {
    places.add('職場', 'https://work.example/webdav/');
    app = mount(App, { target });
    await settle();
    expect(sideNames()).toEqual(['me', '職場']);
    expect(called('dav_list')).toEqual([]);
    button('職場').click();
    await settle();
    expect(called('dav_list')).toEqual([{ place: places.list[0].id, base: 'https://work.example/webdav/', path: '' }]);
  });

  it('フォルダを開く・このデバイスへ戻っても、それぞれ開いていた場所のまま', async () => {
    places.add('自宅', 'https://nas.example/dav/');
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    target.querySelector<HTMLElement>('.file-explorer-row')!.click();
    await settle();
    target.querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await settle();
    expect(names()).toEqual(['in.txt']);
    button('me').click();
    await settle();
    expect(names()).toEqual(['local.txt']);
    button('自宅').click();
    await settle();
    expect(names()).toEqual(['in.txt']);
  });

  it('ほかの置き場所でコピーしたものを貼り付けると、中身を画面に通さずに受け取る（OS のクリップボードは使わない）', async () => {
    places.add('自宅', 'https://nas.example/dav/');
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url);
      return new Response('body');
    });
    try {
      app = mount(App, { target });
      await settle();
      button('自宅').click();
      await settle();
      const row = [...target.querySelectorAll<HTMLElement>('.file-explorer-name-text')].find((n) => n.textContent === 'a.txt')!.closest<HTMLElement>('.file-explorer-item')!;
      row.querySelector<HTMLElement>('.file-explorer-row')!.click();
      await settle();
      button('コピー').click();
      await settle();
      button('me').click();
      await settle();
      expect(names()).toEqual(['local.txt']);
      button('貼り付け').click();
      await vi.waitFor(() => expect(fake.calls.some((c) => c[0] === 'net_get_local')).toBe(true));
      expect(fetched).toEqual([]);
      expect(called('net_get_local')).toMatchObject([{ from: { proto: 'dav', base: 'https://nas.example/dav/', path: 'a.txt' }, dest: '/home/me/a.txt' }]);
      await vi.waitFor(() => expect([...document.querySelectorAll('.toast')].map((t) => t.textContent).join('\n')).toContain('1 件をコピーしました'));
      // コピーなので、元は消さない
      expect(called('dav_remove')).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('削除は、ゴミ箱ではなく完全な削除。件数つきで確認し（1 件でも）、答えるまで消さない', async () => {
    places.add('自宅', 'https://nas.example/dav/');
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    const row = [...target.querySelectorAll<HTMLElement>('.file-explorer-name-text')].find((n) => n.textContent === 'a.txt')!.closest<HTMLElement>('.file-explorer-item')!;
    row.querySelector<HTMLElement>('.file-explorer-row, a, button')!.click();
    await settle();
    button('削除').click();
    await settle();
    const modal = document.querySelector('.modal')!;
    expect(modal.textContent).toContain('1 件を完全に削除しますか');
    expect(modal.textContent).toContain('元に戻せません');
    expect(called('dav_remove')).toEqual([]);
    button('完全に削除').click();
    await settle();
    expect(called('dav_remove')).toEqual([{ place: places.list[0].id, base: 'https://nas.example/dav/', path: 'a.txt' }]);
    expect(called('fs_trash')).toEqual([]);
    expect(names()).toEqual(['docs']);
    const toast = document.querySelector('.toast')!;
    expect(toast.textContent).toContain('1 件を完全に削除しました');
    expect(toast.querySelector('.toast-action')).toBeNull();
  });

  it('つながらないときは、左の一覧に印と、理由・再読み込みを出す', async () => {
    places.add('自宅', 'https://nas.example/dav/');
    fake.state.offline = true;
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    expect(target.querySelector('.place-broken')).not.toBeNull();
    expect([...target.querySelectorAll('.places .place-open')].find((b) => b.textContent?.includes('自宅'))!.getAttribute('data-tooltip')).toContain('connection refused');
    expect(target.querySelector('.file-explorer-error')!.textContent).toContain('接続できません');
    fake.state.offline = false;
    button('再読み込み').click();
    await settle();
    expect(names()).toEqual(['docs', 'a.txt']);
    expect(target.querySelector('.place-broken')).toBeNull();
  });

  it('つながらなくても、持っているインデックスで候補に出る。選ぶと、いつもの接続のエラーを出す', async () => {
    places.add('自宅', 'https://nas.example/dav/', true);
    app = mount(App, { target });
    await settle();
    const hits = () => document.querySelector('.bookmark-search-list')?.textContent ?? '';
    openJump();
    await settle();
    query('in.txt');
    await vi.waitFor(() => expect(hits()).toContain('自宅: docs/in.txt'));
    key('Escape');
    document.querySelector<HTMLInputElement>('input[aria-label="フォルダやファイルにジャンプ"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(document.querySelector('.bookmark-search-list')).toBeNull();

    // 開こうとしてつながらなかったあとも、候補は残る
    fake.state.offline = true;
    button('自宅').click();
    await settle();
    expect(target.querySelector('.file-explorer-error')!.textContent).toContain('接続できません');
    openJump();
    await settle();
    query('in.txt');
    await vi.waitFor(() => expect(hits()).toContain('自宅: docs/in.txt'));
    fake.calls.length = 0;
    document.querySelector<HTMLInputElement>('input[aria-label="フォルダやファイルにジャンプ"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(called('dav_list')).toContainEqual({ place: places.list[0].id, base: 'https://nas.example/dav/', path: 'docs' });
    expect(target.querySelector('.file-explorer-error')!.textContent).toContain('接続できません');
  });

  it('直す: 名前と URL を変えると、新しい接続先で読み込み直す。外す: 確認のあと一覧から外す（保存を消す）だけで、場所のファイルは消さない', async () => {
    places.add('自宅', 'https://nas.example/dav/', true);
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    button('「自宅」を編集').click();
    await settle();
    type('place-name', '実家');
    type('place-url', 'https://old.example/dav');
    submit();
    await settle();
    expect(sideNames()).toEqual(['me', '実家']);
    expect(called('dav_list').at(-1)).toEqual({ place: expect.any(String), base: 'https://old.example/dav/', path: '' });

    button('「実家」を編集').click();
    await settle();
    button('一覧から外す').click();
    await settle();
    expect(document.querySelector('.modal')!.textContent).toContain('ファイルは残ります');
    button('外す').click();
    await settle();
    expect(sideNames()).toEqual(['me']);
    expect(places.list).toEqual([]);
    expect(names()).toEqual(['local.txt']);
    expect(called('dav_remove')).toEqual([]);
    // 検索対象でなくなったアドレスは、サーバーに置いたインデックスを消す
    expect(called('network_index_unshare')).toEqual([{ url: 'https://nas.example/dav/' }, { url: 'https://old.example/dav/' }]);
  });

  it('外すのを取り消せば、そのまま残る', async () => {
    places.add('自宅', 'https://nas.example/dav/');
    app = mount(App, { target });
    await settle();
    button('「自宅」を編集').click();
    await settle();
    button('一覧から外す').click();
    await settle();
    // 危険な操作の確認は、実行ボタンにフォーカスがある
    expect(document.activeElement).toBe(document.querySelector('.confirm-dialog-ok'));
    button('キャンセル').click();
    await settle();
    expect(places.list).toHaveLength(1);
  });
});

describe('Pinohub Share の場所', () => {
  it('Pinohub にサーバーがあれば、起動でネットワークの場所に足して固定し、つないでおく（編集ボタンは出さない）', async () => {
    fake.pinohub.server = server('connected');
    app = mount(App, { target });
    await settle();
    // 同じサーバー機の SMB（ファイルサーバー）も、初めてだけ足す
    expect(sideNames()).toEqual(['me', 'Pinohub Share', 'ファイルサーバー']);
    expect(places.list.map((p) => p.url)).toEqual(['smb://100.1.2.3/pinohub-share/', 'smb://100.1.2.3/']);
    // Pinohub Share のドライブ行には編集ボタンを出さない
    const disnansRow = [...target.querySelectorAll('.place-row')].find((r) => r.textContent?.includes('Pinohub Share'))!;
    expect(disnansRow.querySelector('button[data-tooltip="編集"]')).toBeNull();
    // 共有のアカウントは利用者が入れなくてよい
    expect(called('dav_cred_set')).toEqual([{ place: places.list[0].id, base: 'smb://100.1.2.3/pinohub-share/', user: 'pinohub', password: 'pinohub', key: null }]);
    // 開かなくても、いちばん上を読んでおく
    expect(called('smbnet_list')).toEqual([{ place: places.list[0].id, base: 'smb://100.1.2.3/pinohub-share/', path: '' }]);
    expect(names()).toEqual(['local.txt']);
    openJump();
    await settle();
    query('in.txt');
    await vi.waitFor(() => expect(document.querySelector('.bookmark-search-list')?.textContent).toContain('Pinohub Share: docs/in.txt'));
    // サーバーの一覧を受け取れるように、共有の中のフォルダとサーバーを伝える
    const targets = [{ id: places.list[0].id, url: places.list[0].url, held: false, share: '' }, { id: places.list[1].id, url: places.list[1].url, held: false, share: null }];
    expect(called('network_index_sync').at(-1)).toEqual({ targets, config: { server: 'http://100.1.2.3:8100', rebuild: 'on' } });
    expect(called('dav_list')).toEqual([]);
  });

  it('searches a Pinohub Share saved earlier by default, and keeps the choice when it is turned off', async () => {
    fake.pinohub.server = server('connected');
    places.add('Pinohub Share', 'smb://100.1.2.3/pinohub-share/');
    localStorage.setItem('fixplor.disnans', JSON.stringify({ id: places.list[0].id, server: DISNANS }));
    app = mount(App, { target });
    await settle();
    const [place] = places.list;
    expect(place.url).toBe('smb://100.1.2.3/pinohub-share/');
    key(',', true);
    await settle();
    target.querySelector<HTMLButtonElement>('.settings-link-network')!.click();
    await settle();
    const opt = target.querySelector<HTMLInputElement>('.network-index input')!;
    expect(opt.checked).toBe(true);
    opt.click();
    await settle();
    places.reload();
    await settle();
    expect(opt.checked).toBe(false);
    expect(places.get(place.id)).toEqual({ ...place, jumpIndex: false });
    expect(called('network_index_unshare')).toContainEqual({ url: place.url });
    // 入れたのは起動のときの共有のアカウントだけ（検索の設定では触らない）
    expect(called('dav_cred_set')).toHaveLength(1);
    expect(called('dav_cred_clear')).toEqual([]);

    openJump();
    await settle();
    query('in.txt');
    await settle();
    expect(called('smbnet_list')).toEqual([{ place: place.id, base: place.url, path: '' }]);
    expect(document.querySelector('.bookmark-search-list')?.textContent ?? '').not.toContain('Pinohub Share: docs/in.txt');
    expect(called('dav_list')).toEqual([]);
  });

  it('Pinohub が停止中でも、持っているインデックスは消さずに探せる', async () => {
    fake.pinohub.server = server('connected');
    app = mount(App, { target });
    await settle();
    const hits = () => document.querySelector('.bookmark-search-list')?.textContent ?? '';
    openJump();
    await settle();
    query('in.txt');
    await vi.waitFor(() => expect(hits()).toContain('Pinohub Share: docs/in.txt'));
    fake.calls.length = 0;
    tell(server('stopped'));
    await settle();
    expect(hits()).toContain('Pinohub Share: docs/in.txt');
    expect(called('network_index_sync').at(-1)).toMatchObject({ targets: [{ id: places.list[0].id, held: true }, { id: places.list[1].id, held: true }] });
    expect(called('network_index_forget')).toEqual([]);
    expect(shareLists()).toEqual([]);
  });

  it('設定の「インデックスの再作成」は、このデバイスに保存して伝える', async () => {
    places.add('自宅', 'https://nas.example/dav/', true);
    app = mount(App, { target });
    await settle();
    key(',', true);
    await settle();
    target.querySelector<HTMLButtonElement>('.settings-link-network')!.click();
    await settle();
    const select = target.querySelector<HTMLSelectElement>('.network-rebuild select')!;
    expect(select.value).toBe('on');
    select.value = 'off';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(localStorage.getItem('fixplor.networkRebuild')).toBe('off');
    expect(called('network_index_sync').at(-1)).toMatchObject({ config: { rebuild: 'off' } });
  });

  it('Pinohub にサーバーが無ければ、何も足さない', async () => {
    fake.pinohub.server = server('unset', { url: '' });
    app = mount(App, { target });
    await settle();
    expect(sideNames()).toEqual(['me']);
    expect(called('dav_list')).toEqual([]);
  });

  /** The two places as a run with a connected Pinohub left them */
  const addedBefore = (): void => {
    places.add('Pinohub Share', 'smb://100.1.2.3/pinohub-share/');
    places.add('ファイルサーバー', 'smb://100.1.2.3/');
    localStorage.setItem('fixplor.disnans', JSON.stringify({ id: places.list[0].id, server: DISNANS }));
    localStorage.setItem('fixplor.fileserver', JSON.stringify({ id: places.list[1].id, server: DISNANS }));
  };
  const centre = (): string => target.querySelector('.connection-state')?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const shareLists = (): unknown[] => called('smbnet_list').filter((a) => (a as { base: string }).base.endsWith('/pinohub-share/'));

  it('Pinohub の返事がまだ無い起動の直後は、保存してある場所をそのまま読む', async () => {
    addedBefore();
    app = mount(App, { target });
    await settle();
    expect(sideNames()).toEqual(['me', 'Pinohub Share', 'ファイルサーバー']);
    button('Pinohub Share').click();
    await settle();
    expect(names()).toContain('a.txt');
    expect(centre()).toBe('');
  });

  it('Pinohub が停止中なら、場所は残して2 つの場所に状態を出し、つながったら一覧を読む', async () => {
    addedBefore();
    fake.pinohub.server = server('stopped');
    app = mount(App, { target });
    await settle();
    expect(sideNames()).toEqual(['me', 'Pinohub Share', 'ファイルサーバー']);
    button('Pinohub Share').click();
    await settle();
    // Nothing is connected to, and the first moment shows nothing
    expect(shareLists()).toEqual([]);
    expect(centre()).toBe('');
    await vi.waitFor(() => expect(centre()).toContain('Pinohub が停止中'), { timeout: 3000 });
    button('Pinohub を起動').click();
    await settle();
    expect(fake.pinohub.opened).toBe(1);
    button('ファイルサーバー').click();
    await settle();
    expect(centre()).toContain('Pinohub が停止中');
    expect(called('smbnet_list')).toEqual([]);

    tell(server('connected'));
    await settle();
    expect(centre()).toBe('');
    expect(names()).toEqual(['public']);
    button('Pinohub Share').click();
    await settle();
    expect(names()).toContain('a.txt');
  });

  it('状態は 2 つの場所だけに出す。利用者が足した場所と、名前を変えたファイルサーバーは、そのままつなぐ', async () => {
    addedBefore();
    places.add('NAS', 'smb://nas/');
    places.update(places.list[1].id, '自宅の NAS', places.list[1].url);
    fake.pinohub.server = server('missing', { installed: false, url: '' });
    app = mount(App, { target });
    await settle();
    for (const name of ['NAS', '自宅の NAS']) {
      button(name).click();
      await settle();
      expect(names()).toEqual(['public']);
      expect(target.querySelector('.connection-state')).toBeNull();
    }
    button('Pinohub Share').click();
    await vi.waitFor(() => expect(centre()).toContain('Pinohub が必要'), { timeout: 3000 });
  });

  it('読んだ一覧は、Pinohub が停止しても残す', async () => {
    addedBefore();
    fake.pinohub.server = server('connected');
    app = mount(App, { target });
    await settle();
    button('Pinohub Share').click();
    await settle();
    tell(server('stopped'));
    await new Promise((r) => setTimeout(r, 1700));
    flushSync();
    expect(names()).toContain('a.txt');
    expect(centre()).toBe('');
  });

  it('Pinohub のサーバーが変われば、2 つの場所のアドレスを変え、開いているフォルダを読み直す', async () => {
    addedBefore();
    places.add('NAS', 'smb://nas/');
    fake.pinohub.server = server('connected');
    app = mount(App, { target });
    await settle();
    button('Pinohub Share').click();
    await settle();
    tell(server('connected', { url: 'http://100.9.9.9:8100' }));
    await settle();
    expect(places.list.map((p) => p.url)).toEqual(['smb://100.9.9.9/pinohub-share/', 'smb://100.9.9.9/', 'smb://nas/']);
    expect(shareLists().at(-1)).toEqual({ place: places.list[0].id, base: 'smb://100.9.9.9/pinohub-share/', path: '' });
    expect(names()).toContain('a.txt');
    // the small copies of images of the old server go too
    expect(called('thumbs_forget')).toEqual([{ place: places.list[0].id }, { place: places.list[1].id }]);
  });

  it('tells once after the start which places are added, so that copies of images of others are removed', async () => {
    places.add('NAS', 'smb://nas/');
    app = mount(App, { target });
    await settle();
    expect(called('thumbs_keep')).toEqual([{ places: [[places.list[0].id, 'smb://nas/']] }]);
  });
});

describe('左の欄で、いま見ている置き場所を押す', () => {
  const here = (): string => [...target.querySelectorAll('.file-explorer-crumb')].map((c) => c.textContent?.trim()).join('/');
  const enter = async (name: string): Promise<void> => {
    const item = [...target.querySelectorAll<HTMLElement>('.file-explorer-name-text')].find((n) => n.textContent === name)!.closest<HTMLElement>('.file-explorer-item')!;
    item.querySelector<HTMLElement>('.file-explorer-row')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await settle();
  };
  const press = async (label: string): Promise<void> => {
    button(label).click();
    await settle();
  };
  const tabs = (): string[] => [...target.querySelectorAll('[role="tab"] .tab-label')].map((t) => t.textContent ?? '');
  const arrow = async (k: 'ArrowLeft' | 'ArrowRight'): Promise<void> => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, altKey: true, bubbles: true, cancelable: true }));
    await settle();
  };
  const deepInShare = async (): Promise<void> => {
    fake.pinohub.server = server('connected');
    fake.dav.set('docs/sub', { kind: 'dir', etag: 'sub' });
    app = mount(App, { target });
    await settle();
    await press('Pinohub Share');
    await enter('docs');
    await enter('sub');
    expect(here()).toBe('Pinohub Share/docs/sub');
  };

  it('Pinohub Share の中のフォルダから押すと、いちばん上へ移る。「戻る」「進む」で行き来できる', async () => {
    await deepInShare();
    await press('Pinohub Share');
    expect(here()).toBe('Pinohub Share');
    // いちばん上には、共有のゴミ箱（.trash）も並ぶ
    expect(names()).toEqual(['.trash', 'docs', 'a.txt']);
    await arrow('ArrowLeft');
    expect(here()).toBe('Pinohub Share/docs/sub');
    await arrow('ArrowRight');
    expect(here()).toBe('Pinohub Share');
  });

  it('いちばん上で押しても、履歴は増えない', async () => {
    await deepInShare();
    await press('Pinohub Share');
    await press('Pinohub Share');
    await press('Pinohub Share');
    await arrow('ArrowLeft');
    expect(here()).toBe('Pinohub Share/docs/sub');
  });

  it('ほかの置き場所から押すと、前に開いていたフォルダに戻り、もう一度押すと、いちばん上へ移る', async () => {
    await deepInShare();
    await press('me');
    await press('Pinohub Share');
    expect(here()).toBe('Pinohub Share/docs/sub');
    await press('Pinohub Share');
    expect(here()).toBe('Pinohub Share');
  });

  it('利用者が足した場所・ファイルサーバーも同じ', async () => {
    places.add('自宅', 'https://nas.example/dav/');
    places.add('共有', 'smb://nas/');
    app = mount(App, { target });
    await settle();
    await press('自宅');
    await enter('docs');
    await press('自宅');
    expect(here()).toBe('自宅');
    expect(names()).toEqual(['docs', 'a.txt']);
    await press('共有');
    await enter('public');
    expect(here()).toBe('共有/public');
    await press('共有');
    expect(here()).toBe('共有');
    expect(names()).toEqual(['public']);
  });

  it('「ブックマークから検索」で、いま見ている置き場所を選んでも、いちばん上へ移る', async () => {
    await deepInShare();
    key('F1');
    await settle();
    const pick = async (label: string, text: string): Promise<void> => {
      const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await settle();
    };
    await pick('コマンドパレット', 'ブックマークから検索');
    await pick('ブックマークから検索', 'Pinohub Share');
    expect(here()).toBe('Pinohub Share');
  });

  it.each([
    ['Ctrl+クリック', new MouseEvent('click', { ctrlKey: true, bubbles: true, cancelable: true })],
    ['中クリック', new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })],
  ])('%s は、いちばん上を新しいタブで開き、見ているタブは変えない', async (_, event) => {
    await deepInShare();
    button('Pinohub Share').dispatchEvent(event);
    await settle();
    expect(here()).toBe('Pinohub Share/docs/sub');
    expect(tabs()).toEqual(['sub', 'Pinohub Share']);
    target.querySelectorAll<HTMLElement>('[role="tab"]')[1].click();
    await settle();
    expect(here()).toBe('Pinohub Share');
  });
});

describe('ネットワークの場所（SMB：アプリの中でつないで開く）', () => {
  it('共有名があっても無くても、アプリの中でつないで一覧を出す（dav_list は呼ばない）', async () => {
    app = mount(App, { target });
    await settle();
    await addPlace('共有', 'smb://nas/public');
    expect(called('smbnet_list')).toEqual([{ place: places.list[0].id, base: 'smb://nas/public/', path: '' }]);
    expect(called('dav_list')).toEqual([]);
    expect(names()).toEqual(['public']);
    expect(sideNames()).toEqual(['me', '共有']);
  });

  it('共有名が無いときも、アプリの中でつないで共有の一覧を出す', async () => {
    app = mount(App, { target });
    await settle();
    await addPlace('ホスト', 'smb://nas');
    expect(called('smbnet_list')).toEqual([{ place: places.list[0].id, base: 'smb://nas/', path: '' }]);
    expect(names()).toEqual(['public']);
  });

  it('共有名の無い SMB も検索対象になり、見つけたファイルを選べる', async () => {
    places.add('ホスト', 'smb://nas');
    fake.dav.set('public/indexed.txt', { kind: 'file', etag: 'smb-file' });
    app = mount(App, { target });
    await settle();
    const [place] = places.list;
    openJump();
    await settle();
    const input = query('indexed.txt');
    await vi.waitFor(() => expect(document.querySelector('.bookmark-search-list')?.textContent).toContain('ホスト: public/indexed.txt'));
    expect(called('network_index_sync').at(-1)).toMatchObject({ targets: [{ id: place.id, url: 'smb://nas/', share: null }] });
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await settle();
    expect(target.querySelector('[data-path="public/indexed.txt"].file-explorer-item-selected')).not.toBeNull();
  });

  it('つなげなければ、理由を出して、開いたままにする', async () => {
    fake.state.smbFail = true;
    app = mount(App, { target });
    await settle();
    await addPlace('共有', 'smb://nas/public');
    // 認証の失敗は案内 1 つだけ（一覧の「読み込めませんでした: SMB […]」と「再読み込み」は重ねない）
    expect(document.querySelector('.auth-banner')?.textContent).toContain('認証できませんでした');
    expect(document.body.textContent).not.toContain('再読み込み');
  });
});

describe('認証（Basic・認証情報は fixplor 独自の保管先）', () => {
  const credSets = (): Record<string, unknown>[] => called('dav_cred_set') as Record<string, unknown>[];

  it('ユーザー名とパスワードを付けて追加すると、パスワードは Rust（キーチェーン）へだけ渡る。デバイスに保存するのは、名前と URL だけ', async () => {
    app = mount(App, { target });
    await settle();
    button('ネットワークの場所を追加').click();
    await settle();
    type('place-url', 'https://nas.example/dav');
    type('place-name', '自宅');
    type('place-user', 'taro');
    await settle();
    type('place-password', 's3cret');
    await settle();
    submit();
    await settle();
    expect(credSets()).toEqual([{ place: places.list[0].id, base: 'https://nas.example/dav/', user: 'taro', password: 's3cret', key: null }]);
    expect(localStorage.getItem('fixplor.places')).not.toMatch(/s3cret|taro/);
    expect(JSON.stringify(Object.fromEntries(Object.entries(localStorage)))).not.toContain('s3cret');
    expect(sideNames()).toEqual(['me', '自宅']);
    // 編集で開くと、保管したパスワードが入っていて、伏せ字。目のボタンで見える
    button('「自宅」を編集').click();
    await settle();
    const pw = document.getElementById('place-password') as HTMLInputElement;
    expect([pw.value, pw.type]).toEqual(['s3cret', 'password']);
    button('パスワードを表示').click();
    await settle();
    expect(pw.type).toBe('text');
    button('パスワードを隠す').click();
    await settle();
    expect(pw.type).toBe('password');
  });

  it('ユーザー名があるのにパスワードが空なら、保存しない', async () => {
    app = mount(App, { target });
    await settle();
    button('ネットワークの場所を追加').click();
    await settle();
    type('place-url', 'https://nas.example/dav');
    type('place-user', 'taro');
    await settle();
    expect((document.getElementById('place-password') as HTMLInputElement).type).toBe('password');
    submit();
    await settle();
    expect(document.querySelector('.place-error')!.textContent).toContain('パスワード');
    expect(places.list).toEqual([]);
    expect(credSets()).toEqual([]);
  });

  it('キーチェーンが使えなければ、理由を出して保存しない（置き場所も保存しない。平文では残さない）', async () => {
    fake.state.credFail = true;
    app = mount(App, { target });
    await settle();
    button('ネットワークの場所を追加').click();
    await settle();
    type('place-url', 'https://nas.example/dav');
    type('place-user', 'taro');
    await settle();
    type('place-password', 'pw');
    await settle();
    submit();
    await settle();
    expect(document.querySelector('.place-error')!.textContent).toContain('キーチェーンが使えません');
    expect(places.list).toEqual([]);
    expect(localStorage.getItem('fixplor.places')).toBe('[]');
    expect(document.querySelector('.modal')).not.toBeNull();
  });

  it('編集: 保管したユーザー名・パスワードが入って開く。名前だけ変えても、パスワードは消えない', async () => {
    const p = places.add('自宅', 'https://nas.example/dav/');
    if (!p.ok) throw new Error('x');
    fake.creds.set(p.place.id, { user: 'taro', base: 'https://nas.example/dav/', password: 'old-pass' });
    app = mount(App, { target });
    await settle();
    button('「自宅」を編集').click();
    await settle();
    expect((document.getElementById('place-user') as HTMLInputElement).value).toBe('taro');
    expect((document.getElementById('place-password') as HTMLInputElement).value).toBe('old-pass');
    type('place-name', '実家');
    submit();
    await settle();
    expect(credSets().at(-1)).toMatchObject({ user: 'taro', password: 'old-pass' });
    button('「実家」を編集').click();
    await settle();
    type('place-password', 'new-pass');
    await settle();
    submit();
    await settle();
    expect(credSets().at(-1)).toMatchObject({ user: 'taro', password: 'new-pass' });
  });

  it('keeps the search index of a place saved with the same account, and drops it for another one', async () => {
    const p = places.add('自宅', 'https://nas.example/dav/', true);
    if (!p.ok) throw new Error('x');
    fake.creds.set(p.place.id, { user: 'taro', base: 'https://nas.example/dav/', password: 'old-pass' });
    app = mount(App, { target });
    await settle();
    button('「自宅」を編集').click();
    await settle();
    type('place-name', '実家');
    submit();
    await settle();
    expect(places.list[0].name).toBe('実家');
    expect(called('network_index_forget')).toEqual([]);
    // never left out of the places searched, which would remove its index
    const searched = called('network_index_sync').map((c) => (c as { targets: { id: string }[] }).targets.map((t) => t.id));
    expect(searched.every((ids) => ids.includes(p.place.id))).toBe(true);
    button('「実家」を編集').click();
    await settle();
    type('place-password', 'new-pass');
    await settle();
    submit();
    await settle();
    expect(called('network_index_forget')).toEqual([{ place: p.place.id }]);
  });

  it('URL の頭（プロトコル）は選び。URL ごと貼り付けると、頭を選びに移す', async () => {
    app = mount(App, { target });
    await settle();
    button('ネットワークの場所を追加').click();
    await settle();
    const scheme = document.getElementById('place-scheme') as HTMLSelectElement;
    expect(scheme.value).toBe('https://');
    type('place-url', 'sftp://nas.example/home/');
    await settle();
    expect([scheme.value, (document.getElementById('place-url') as HTMLInputElement).value]).toEqual(['sftp://', 'nas.example/home/']);
    scheme.value = 'ftp://';
    scheme.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    submit();
    await settle();
    expect(places.list[0].url).toBe('ftp://nas.example/home/');
  });

  it('ユーザー名を空にして保存すると、保管した認証情報を消す。外すときも消す', async () => {
    const p = places.add('自宅', 'https://nas.example/dav/');
    if (!p.ok) throw new Error('x');
    fake.creds.set(p.place.id, { user: 'taro', base: 'https://nas.example/dav/' });
    app = mount(App, { target });
    await settle();
    button('「自宅」を編集').click();
    await settle();
    type('place-user', '');
    submit();
    await settle();
    expect(called('dav_cred_clear')).toEqual([{ place: p.place.id }]);
    expect(fake.creds.size).toBe(0);

    fake.creds.set(p.place.id, { user: 'taro', base: 'https://nas.example/dav/' });
    button('「自宅」を編集').click();
    await settle();
    button('一覧から外す').click();
    await settle();
    button('外す').click();
    await settle();
    expect(called('dav_cred_clear')).toHaveLength(2);
    expect(fake.creds.size).toBe(0);
  });

  it('認証が通らない（401）と、案内を出す。「認証情報を入れ直す」でパスワード欄から始まり、保存するともう一度開く', async () => {
    const p = places.add('自宅', 'https://nas.example/dav/');
    if (!p.ok) throw new Error('x');
    fake.creds.set(p.place.id, { user: 'taro', base: 'https://nas.example/dav/' });
    fake.state.auth = true;
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    const banner = document.querySelector('.auth-banner')!;
    expect(banner.textContent).toContain('認証できませんでした');
    // 案内が原因と直し方を出すので、一覧のエラー（読み込めませんでした・再読み込み）は重ねて出さない
    expect(target.textContent).not.toContain('読み込めませんでした');
    expect(target.textContent).not.toContain('再読み込み');
    expect(target.querySelector('.place-broken')).not.toBeNull();
    button('認証情報を入れ直す').click();
    await settle();
    const pw = document.getElementById('place-password') as HTMLInputElement;
    expect(pw).not.toBeNull();
    type('place-password', 'right');
    fake.state.auth = false;
    await settle();
    submit();
    await settle();
    expect(credSets().at(-1)).toMatchObject({ user: 'taro', password: 'right' });
    expect(document.querySelector('.auth-banner')).toBeNull();
    expect(names()).toEqual(['docs', 'a.txt']);
  });

  it('認証が要らない置き場所では、案内を出さない', async () => {
    places.add('自宅', 'https://nas.example/dav/');
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    expect(document.querySelector('.auth-banner')).toBeNull();
  });
});

const FP_A = 'de3cfb11d85e90a8e5590f5d14e5657492ec2564f890bcfb1446f2d9e9e6c62b';
const FP_B = 'bf2d6d76adda241a601f3620056b2486790615 4e09671ca6d3a47217c99beb fd'.replace(/ /g, '');

describe('証明書の固定（自己署名・私的 CA の https）', () => {
  const certText = (): string => document.querySelector('.cert-fp')?.textContent ?? '';

  it('tls で開けないと案内を出す。「証明書を表示」でフィンガープリントを見せ、「信頼する」で固定して読み直す（パスワードは関係しない）', async () => {
    fake.state.cert = { fingerprint: FP_A, not_after: '2126-10-25T04:58:05Z' };
    const p = places.add('自宅', 'https://nas.example/dav/');
    if (!p.ok) throw new Error('x');
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    expect(document.querySelector('.cert-banner')!.textContent).toContain('まだ信頼していない');
    expect(document.querySelector('.cert-banner')!.textContent).not.toContain('信頼を解除');
    button('証明書を表示').click();
    await settle();
    expect(called('dav_cert_probe')).toEqual([{ base: 'https://nas.example/dav/' }]);
    expect(certText()).toBe('DE:3C:FB:11:D8:5E:90:A8:E5:59:0F:5D:14:E5:65:74:92:EC:25:64:F8:90:BC:FB:14:46:F2:D9:E9:E6:C6:2B');
    expect(document.querySelector('.modal')!.textContent).toContain('2126年10月25日');
    // 確認だけでは、何も固定しない
    expect(called('dav_pin_set')).toEqual([]);
    button('この証明書を信頼する').click();
    await settle();
    expect(called('dav_pin_set')).toEqual([{ place: p.place.id, base: 'https://nas.example/dav/', fingerprint: FP_A }]);
    expect(document.querySelector('.modal')).toBeNull();
    expect(document.querySelector('.cert-banner')).toBeNull();
    expect(names()).toEqual(['docs', 'a.txt']);
  });

  it('キャンセルでは固定しない。確かめられなければ理由を出す。OS が信頼している証明書なら、固定は要らないと伝える', async () => {
    fake.state.cert = { fingerprint: FP_A, not_after: null };
    places.add('自宅', 'https://nas.example/dav/');
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    button('証明書を表示').click();
    await settle();
    expect(document.querySelector('.modal')!.textContent).not.toContain('有効期限');
    button('キャンセル').click();
    await settle();
    expect(called('dav_pin_set')).toEqual([]);
    expect(document.querySelector('.cert-banner')).not.toBeNull();
    fake.state.probeFail = true;
    button('証明書を表示').click();
    await settle();
    expect(document.querySelector('.cert-error')!.textContent).toContain('接続できません');
    expect(document.querySelector('.cert-trust')).toBeNull();
    button('閉じる').click();
    await settle();
    fake.state.probeFail = false;
    fake.state.cert = null;
    button('証明書を表示').click();
    await settle();
    expect(document.querySelector('.modal')!.textContent).toContain('この証明書に問題はありません');
    expect(document.querySelector('.cert-trust')).toBeNull();
    [...document.querySelectorAll<HTMLButtonElement>('.modal button')].find((b) => b.textContent?.trim() === '再読み込み')!.click();
    await settle();
    expect(document.querySelector('.modal')).toBeNull();
    expect(document.querySelector('.cert-banner')).toBeNull();
    expect(names()).toEqual(['docs', 'a.txt']);
  });

  it('固定した証明書と違うものが示されると cert_changed。前と今の指紋を並べて警告し、信頼し直すか、解除できる', async () => {
    const p = places.add('自宅', 'https://nas.example/dav/');
    if (!p.ok) throw new Error('x');
    fake.pins.set(p.place.id, { base: 'https://nas.example/dav/', fingerprint: FP_A });
    fake.state.cert = { fingerprint: FP_B, not_after: '2126-10-25T04:58:05Z' };
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    expect(document.querySelector('.cert-banner')!.textContent).toContain('変わりました');
    button('新しい証明書を表示').click();
    await settle();
    const modal = document.querySelector('.modal')!;
    expect(modal.textContent).toContain('なりすましの可能性があります');
    expect([...modal.querySelectorAll('.cert-fp')].map((e) => e.textContent?.replace(/:/g, '').toLowerCase())).toEqual([FP_A, FP_B]);
    button('この証明書を信頼する').click();
    await settle();
    expect(fake.pins.get(p.place.id)!.fingerprint).toBe(FP_B);
    expect(document.querySelector('.cert-banner')).toBeNull();
    expect(names()).toEqual(['docs', 'a.txt']);
  });

  it('信頼を解除すると、通常の確かめに戻る（自己署名なら、また tls の案内）', async () => {
    const p = places.add('自宅', 'https://nas.example/dav/');
    if (!p.ok) throw new Error('x');
    fake.pins.set(p.place.id, { base: 'https://nas.example/dav/', fingerprint: FP_A });
    fake.state.cert = { fingerprint: FP_B, not_after: null };
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    button('信頼を解除').click();
    await settle();
    expect(fake.pins.has(p.place.id)).toBe(false);
    expect(document.querySelector('.cert-banner')!.textContent).toContain('まだ信頼していない');
    expect(document.querySelector('.cert-banner')!.textContent).not.toContain('変わりました');
  });

  it('直すダイアログに信頼した証明書を出し、解除できる。URL を変えて保存すると固定は消える。外すときも消す', async () => {
    const p = places.add('自宅', 'https://nas.example/dav/');
    if (!p.ok) throw new Error('x');
    fake.pins.set(p.place.id, { base: 'https://nas.example/dav/', fingerprint: FP_A });
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    button('「自宅」を編集').click();
    await settle();
    expect(document.querySelector('.place-pin-fp')!.textContent).toContain('DE:3C:FB:11');
    // URL を変えて保存 → 固定は外れる
    type('place-url', 'https://other.example/dav/');
    await settle();
    submit();
    await settle();
    expect(fake.pins.has(p.place.id)).toBe(false);
    fake.pins.set(p.place.id, { base: 'https://other.example/dav/', fingerprint: FP_A });
    button('「自宅」を編集').click();
    await settle();
    button('信頼を解除').click();
    await settle();
    expect(fake.pins.has(p.place.id)).toBe(false);
    expect(document.querySelector('.modal')).toBeNull();
    fake.pins.set(p.place.id, { base: 'https://other.example/dav/', fingerprint: FP_A });
    button('「自宅」を編集').click();
    await settle();
    button('一覧から外す').click();
    await settle();
    button('外す').click();
    await settle();
    expect(places.list).toEqual([]);
    expect(fake.pins.has(p.place.id)).toBe(false);
  });

  it('固定が別の接続先のものなら、直すダイアログに出さない（効いていない）', async () => {
    const p = places.add('自宅', 'https://nas.example/dav/');
    if (!p.ok) throw new Error('x');
    fake.pins.set(p.place.id, { base: 'https://old.example/dav/', fingerprint: FP_A });
    app = mount(App, { target });
    await settle();
    button('「自宅」を編集').click();
    await settle();
    expect(document.querySelector('.place-pin')).toBeNull();
  });
});

describe('拡大表示（写真・PDF）', () => {
  it('ネットワークの場所の画像も、開くと既定アプリへ。プレビューは Rust の中継で表示して Esc で閉じる', async () => {
    fake.dav.set('p.png', { kind: 'file', etag: 'e' });
    fake.dav.set('q.png', { kind: 'file', etag: 'q' });
    places.add('自宅', 'https://nas.example/dav/');
    app = mount(App, { target });
    await settle();
    button('自宅').click();
    await settle();
    const r = [...target.querySelectorAll<HTMLElement>('.file-explorer-name-text')].find((n) => n.textContent === 'p.png')!.closest<HTMLElement>('.file-explorer-item')!;
    const row = r.querySelector<HTMLElement>('.file-explorer-row, a, button')!;
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await settle();
    expect(called('edits_open')).toEqual([expect.objectContaining({ proto: 'dav', path: 'p.png', placeName: '自宅' })]);
    expect(called('fs_open')).toEqual([{ path: '/tmp/p.png' }]);
    expect(document.querySelector('.lightbox')).toBeNull();
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(called('edits_open')).toHaveLength(1);
    const view = document.querySelector('.lightbox')!;
    expect(view).not.toBeNull();
    const src = view.querySelector('img')!.getAttribute('src')!;
    expect(src).toMatch(/^fixdav:\/\/localhost\//);
    expect(decodeURIComponent(decodeURIComponent(src))).toContain('https://nas.example/dav/');
    const incoming = view.querySelector<HTMLImageElement>('img[alt="q.png"]');
    expect(incoming).not.toBeNull();
    view.querySelector<HTMLButtonElement>('.lightbox-next')!.click();
    await vi.waitFor(() => expect(view.querySelector('.lightbox-file-name')?.textContent).toBe('q.png'));
    expect(view.querySelector('.lightbox-slide-current img')).toBe(incoming);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(document.querySelector('.lightbox')).toBeNull();
  });
});
