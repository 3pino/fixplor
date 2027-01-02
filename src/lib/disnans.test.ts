import { describe, expect, it } from 'vitest';
import type { PinohubServer } from '@3pino/app-kit-web/pinohub';
import { DISNANS_KEY, disnansUrlOf, ensureShareCred, pinohubCover, readFileServer, readShareServer, shareThumbUrl, shareUrlOf, smbUrlOf, syncDisnansPlace, syncFileServerPlace, type PlaceList } from './disnans';
import type { DavPlace } from './places.svelte';

function fakePlaces(initial: DavPlace[] = []): PlaceList & { list: DavPlace[] } {
  let seq = 0;
  const me = {
    list: [...initial],
    get: (id: string) => me.list.find((p) => p.id === id),
    add(name: string, url: string) {
      const place = { id: `p${++seq}`, name, url };
      me.list = [...me.list, place];
      return { ok: true as const, place };
    },
    update(id: string, name: string, url: string, jumpIndex?: boolean) {
      const place = { id, name, url, ...(jumpIndex === undefined ? {} : { jumpIndex }) };
      me.list = me.list.map((p) => (p.id === id ? place : p));
      return { ok: true as const, place };
    },
  };
  return me;
}

function fakeStore(): { read(k: string): string | null; write(k: string, v: string): void; map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, read: (k) => map.get(k) ?? null, write: (k, v) => void map.set(k, v) };
}

describe('Pinohub のサーバー', () => {
  it('Disnans のサーバーは、pinohub のサーバーの /disnans', () => {
    expect(disnansUrlOf({ installed: true, url: 'http://100.1.2.3:8100' })).toBe('http://100.1.2.3:8100/disnans');
    expect(disnansUrlOf({ installed: true, url: ' http://h:8100/ ' })).toBe('http://h:8100/disnans');
  });

  it('Pinohub が無い・未設定なら null', () => {
    expect(disnansUrlOf(null)).toBeNull();
    expect(disnansUrlOf({ installed: false, url: '' })).toBeNull();
    expect(disnansUrlOf({ installed: true, url: '' })).toBeNull();
  });
});

describe('Pinohub Share の場所', () => {
  it('共有フォルダの URL は、サーバーと同じホストの pinohub-share 共有', () => {
    expect(shareUrlOf('http://100.1.2.3:8080')).toBe('smb://100.1.2.3/pinohub-share/');
    expect(shareUrlOf('http://100.1.2.3:8100/disnans/')).toBe('smb://100.1.2.3/pinohub-share/');
    expect(shareUrlOf('not a url')).toBeNull();
  });

  it('共有のアカウントを入れる。前のものは一度だけ置き換え、入れ直したものは変えない', async () => {
    const saved = new Map<string, { user: string; base: string }>([['p', { user: 'old', base: 'smb://h/pinohub-share/' }]]);
    const sets: unknown[][] = [];
    const creds = {
      info: async (place: string) => saved.get(place) ?? null,
      set: async (place: string, base: string, user: string, password: string | null) => {
        sets.push([place, base, user, password]);
        saved.set(place, { user, base });
      },
    };
    const store = fakeStore();
    const place = { id: 'p', url: 'smb://h/pinohub-share/' };
    await ensureShareCred(creds, place, store);
    expect(sets).toEqual([['p', 'smb://h/pinohub-share/', 'pinohub', 'pinohub']]);

    saved.set('p', { user: 'mine', base: place.url });
    await ensureShareCred(creds, place, store);
    expect(sets).toHaveLength(1);

    // 消したときと、サーバーが変わったときは入れ直す
    saved.delete('p');
    await ensureShareCred(creds, place, store);
    await ensureShareCred(creds, { id: 'p', url: 'smb://other/pinohub-share/' }, store);
    expect(sets.map((s) => s[1])).toEqual([place.url, place.url, 'smb://other/pinohub-share/']);
  });

  it('接続先があれば、ネットワークの場所に足す。2 回目は足さない', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncDisnansPlace('http://h:8080', places, store);
    expect(places.list).toEqual([{ id, name: 'Pinohub Share', url: 'smb://h/pinohub-share/' }]);
    expect(syncDisnansPlace('http://h:8080', places, store)).toBe(id);
    expect(places.list).toHaveLength(1);
  });

  it('接続先が無ければ、何もしない', () => {
    const places = fakePlaces();
    const store = fakeStore();
    expect(syncDisnansPlace(null, places, store)).toBeNull();
    expect(places.list).toEqual([]);
    expect(store.map.size).toBe(0);
  });

  it('同じサーバーを別の書き方で持つデバイスと、互いに書き換えない', () => {
    // 場所の一覧はそろい、記録はデバイスごと
    const places = fakePlaces();
    const [a, b] = [fakeStore(), fakeStore()];
    const id = syncDisnansPlace('http://h:8080', places, a)!;
    const shared = places.list;
    expect(syncDisnansPlace('http://h.example.ts.net:8080', places, b)).toBe(id);
    for (let i = 0; i < 2; i++) {
      expect(syncDisnansPlace('http://h:8080', places, a)).toBe(id);
      expect(syncDisnansPlace('http://h.example.ts.net:8080', places, b)).toBe(id);
    }
    expect(places.list).toEqual(shared);
    // 他のデバイスの一覧に置き換わって、記録の id が無くなっても、足さない
    places.list = [{ id: 'theirs', name: 'Pinohub Share', url: 'smb://h/pinohub-share/' }];
    expect(syncDisnansPlace('http://h.example.ts.net:8080', places, b)).toBe('theirs');
    expect(places.list).toHaveLength(1);
  });

  it('同じ URL の場所が先にあれば、それを使う', () => {
    const places = fakePlaces([{ id: 'mine', name: '共有', url: 'smb://h/pinohub-share/' }]);
    expect(syncDisnansPlace('http://h:8080', places, fakeStore())).toBe('mine');
    expect(places.list).toHaveLength(1);
  });

  it('Disnans の接続先が変わっても、名前と検索の設定は保つ', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncDisnansPlace('http://h:8080', places, store)!;
    places.update(id, '家の共有', places.get(id)!.url, false);
    expect(syncDisnansPlace('http://other:8100/disnans', places, store)).toBe(id);
    expect(places.get(id)).toEqual({ id, name: '家の共有', url: 'smb://other/pinohub-share/', jumpIndex: false });
    expect(JSON.parse(store.map.get(DISNANS_KEY)!)).toEqual({ id, server: 'http://other:8100/disnans' });
  });

  it('一覧から消えていても、接続先があればアプリ側で付け直す（常に固定）', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncDisnansPlace('http://h:8080', places, store)!;
    places.list = places.list.filter((p) => p.id !== id);
    const nextId = syncDisnansPlace('http://other:8100/disnans', places, store);
    expect(nextId).not.toBeNull();
    expect(places.list).toEqual([{ id: nextId, name: 'Pinohub Share', url: 'smb://other/pinohub-share/' }]);
  });
});

describe('Pinohub の状態の表示', () => {
  const server = (over: Partial<PinohubServer>): PinohubServer => ({
    phase: 'connected', installed: true, denied: false, v: 1, url: 'http://h:8100', login: '', state: '', error: '', version: '0.3.16', tailnet: 'running', serverPeer: 'online', problem: '', overridden: false, ...over,
  });
  const title = (s: PinohubServer | null, listing: Parameters<typeof pinohubCover>[1]) => pinohubCover(s, listing, false)?.title ?? null;
  const failed = { kind: 'error' as const, message: 'x', at: 0 };

  it('接続できない間は、読んでいないフォルダに状態を出す', () => {
    expect(title(server({ phase: 'missing', installed: false }), undefined)).toBe('Pinohub が必要');
    expect(title(server({ phase: 'old' }), undefined)).toBe('Pinohub の更新が必要');
    expect(title(server({ phase: 'stopped' }), { kind: 'loading' })).toBe('Pinohub が停止中');
    expect(title(server({ phase: 'unset', url: '' }), failed)).toBe('サーバーが未設定');
    expect(title(server({ phase: 'stopped', settling: true }), undefined)).toBe('接続中');
  });

  it('返事が無い間、読めたフォルダ、接続できる間に読んでいるフォルダは、そのまま', () => {
    expect(title(null, undefined)).toBeNull();
    expect(title(server({ phase: 'stopped' }), { kind: 'ok', entries: new Map() })).toBeNull();
    expect(title(server({ phase: 'connecting' }), { kind: 'loading' })).toBeNull();
    expect(title(server({ serverPeer: 'offline' }), undefined)).toBeNull();
  });

  it('読めなかった理由は、Pinohub から分かるときだけ出す', () => {
    expect(title(server({ serverPeer: 'offline' }), failed)).toBe('サーバーのデバイスがオフライン');
    expect(title(server({}), failed)).toBeNull();
  });

  it('ゴミ箱の接続先は、最後に受け取ったものを読む', () => {
    const store = fakeStore();
    expect(readShareServer(store)).toBeNull();
    syncDisnansPlace('http://h:8100/disnans', fakePlaces(), store);
    expect(readShareServer(store)).toBe('http://h:8100/disnans');
  });
});

describe('サーバー機の SMB（ファイルサーバー）', () => {
  const server = 'http://100.83.29.24:8100/disnans';

  it('接続先は、サーバーと同じホストの smb://', () => {
    expect(smbUrlOf(server)).toBe('smb://100.83.29.24/');
    expect(smbUrlOf('https://cucum-ubu24.tail1234.ts.net/disnans')).toBe('smb://cucum-ubu24.tail1234.ts.net/');
    expect(smbUrlOf(null)).toBeNull();
    expect(smbUrlOf('not a url')).toBeNull();
  });

  it('初めてだけ足す。2 回目は足さない', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncFileServerPlace(server, places, store);
    expect(places.list).toEqual([{ id: 'p1', name: 'ファイルサーバー', url: 'smb://100.83.29.24/' }]);
    expect(syncFileServerPlace(server, places, store)).toBe(id);
    expect(places.list).toHaveLength(1);
    expect(readFileServer(store)).toEqual({ id, url: 'smb://100.83.29.24/' });
  });

  it('利用者が外したら、足し直さない', () => {
    const places = fakePlaces();
    const store = fakeStore();
    syncFileServerPlace(server, places, store);
    places.list = [];
    expect(syncFileServerPlace(server, places, store)).toBeNull();
    expect(places.list).toEqual([]);
  });

  it('同じ URL が別の id であれば（設定ファイルから取り込んだ場所）、それを使う', () => {
    const places = fakePlaces();
    const store = fakeStore();
    syncFileServerPlace(server, places, store);
    places.list = [{ id: 'kept', name: 'NAS', url: 'smb://100.83.29.24/' }];
    expect(syncFileServerPlace(server, places, store)).toBe('kept');
    expect(readFileServer(store)?.id).toBe('kept');
  });

  it('サーバーのホストが変われば URL を変える。名前は利用者が変えたまま', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncFileServerPlace(server, places, store)!;
    places.update(id, '自宅 NAS', 'smb://100.83.29.24/');
    syncFileServerPlace('http://100.9.9.9:8100/disnans', places, store);
    expect(places.list).toEqual([{ id, name: '自宅 NAS', url: 'smb://100.9.9.9/' }]);
  });

  it('同じ URL を利用者が先に足していれば、それを使う', () => {
    const places = fakePlaces([{ id: 'mine', name: 'NAS', url: 'smb://100.83.29.24/' }]);
    expect(syncFileServerPlace(server, places, fakeStore())).toBe('mine');
    expect(places.list).toHaveLength(1);
  });

  it('他のデバイスが別の書き方で足したものを、書き換えずに使う', () => {
    const theirs = { id: 'theirs', name: 'ファイルサーバー', url: 'smb://h.example.ts.net/' };
    const places = fakePlaces([theirs]);
    const store = fakeStore();
    expect(syncFileServerPlace(server, places, store)).toBe('theirs');
    expect(syncFileServerPlace(server, places, store)).toBe('theirs');
    expect(places.list).toEqual([theirs]);
  });

  it('接続先が無ければ何もしない', () => {
    const places = fakePlaces();
    expect(syncFileServerPlace(null, places, fakeStore())).toBeNull();
    expect(places.list).toEqual([]);
  });
});

describe('the thumbnail which the server gives', () => {
  const server = 'http://100.1.2.3:8100/disnans';
  const roots = ['smb://100.1.2.3/pinohub-share/', 'smb://host.example.ts.net/pinohub-share/'];
  const of = (base: string, path: string): string | null => shareThumbUrl(server, roots, base, path);
  const api = (path: string): string => `${server}/api/shared/${path}?thumb=1`;

  it('is asked by the path the server knows, segment by segment', () => {
    expect(of(roots[0], 'public/a b/100%#?.jpg')).toBe(api('a%20b/100%25%23%3F.jpg'));
    expect(of(roots[1], 'disnans-attachments/x.png')).toBe(api('attachments/x.png'));
    // a folder of the share added as a place, and the list of the shares of the host
    expect(of(`${roots[0]}public/%E5%86%99%E7%9C%9F/`, 'a.jpg')).toBe(api('%E5%86%99%E7%9C%9F/a.jpg'));
    expect(of('smb://100.1.2.3/', 'pinohub-share/public/a.jpg')).toBe(api('a.jpg'));
  });

  it('is not asked for a file elsewhere, or one the server would take for another', () => {
    for (const [base, path] of [
      ['smb://100.1.2.3/', 'ssd/public/a.jpg'],
      ['smb://100.9.9.9/pinohub-share/', 'public/a.jpg'],
      [roots[0], 'a.jpg'],
      [roots[0], '.trash/01A/a.jpg'],
      [roots[0], 'public/attachments/x.png'],
      [roots[0], 'public/.Trash/x.png'],
    ]) {
      expect(of(base, path), `${base}${path}`).toBeNull();
    }
    expect(shareThumbUrl(null, roots, roots[0], 'public/a.jpg')).toBeNull();
  });
});
