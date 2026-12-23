import { describe, expect, it } from 'vitest';
import { DISNANS_KEY, disnansUrlOf, readFileServerId, shareUrlOf, smbUrlOf, syncDisnansPlace, syncFileServerPlace, type PlaceList } from './disnans';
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

describe('Disnans の共有フォルダ', () => {
  it('共有フォルダの URL は、サーバーと同じホストの disnans 共有', () => {
    expect(shareUrlOf('http://100.1.2.3:8080')).toBe('smb://100.1.2.3/disnans/');
    expect(shareUrlOf('http://100.1.2.3:8100/disnans/')).toBe('smb://100.1.2.3/disnans/');
    expect(shareUrlOf('not a url')).toBeNull();
  });

  it('接続先があれば、ネットワークの場所に足す。2 回目は足さない', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncDisnansPlace('http://h:8080', places, store);
    expect(places.list).toEqual([{ id, name: 'Disnans', url: 'smb://h/disnans/' }]);
    expect(syncDisnansPlace('http://h:8080', places, store)).toBe(id);
    expect(places.list).toHaveLength(1);
  });

  it('WebDAV で保存した場所は、id と名前を保って SMB に書き換える', () => {
    const places = fakePlaces([{ id: 'old', name: '家の共有', url: 'http://h:8100/disnans/dav/', jumpIndex: false }]);
    const store = fakeStore();
    store.write(DISNANS_KEY, JSON.stringify({ id: 'old', server: 'http://h:8100/disnans' }));
    expect(syncDisnansPlace('http://h:8100/disnans', places, store)).toBe('old');
    expect(places.list).toEqual([{ id: 'old', name: '家の共有', url: 'smb://h/disnans/', jumpIndex: false }]);
  });

  it('接続先が無ければ、何もしない', () => {
    const places = fakePlaces();
    const store = fakeStore();
    expect(syncDisnansPlace(null, places, store)).toBeNull();
    expect(places.list).toEqual([]);
    expect(store.map.size).toBe(0);
  });

  it('同じ URL の場所が先にあれば、それを使う', () => {
    const places = fakePlaces([{ id: 'mine', name: '共有', url: 'smb://h/disnans/' }]);
    expect(syncDisnansPlace('http://h:8080', places, fakeStore())).toBe('mine');
    expect(places.list).toHaveLength(1);
  });

  it('Disnans の接続先が変わっても、名前と検索の設定は保つ', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncDisnansPlace('http://h:8080', places, store)!;
    places.update(id, '家の共有', places.get(id)!.url, false);
    expect(syncDisnansPlace('http://other:8100/disnans', places, store)).toBe(id);
    expect(places.get(id)).toEqual({ id, name: '家の共有', url: 'smb://other/disnans/', jumpIndex: false });
    expect(JSON.parse(store.map.get(DISNANS_KEY)!)).toEqual({ id, server: 'http://other:8100/disnans' });
  });

  it('前に自動で付けた名前（disnans）のままなら、正式名称（Disnans）に付け直す', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncDisnansPlace('http://h:8080', places, store)!;
    places.update(id, 'disnans', places.get(id)!.url);
    expect(syncDisnansPlace('http://h:8080', places, store)).toBe(id);
    expect(places.get(id)!.name).toBe('Disnans');
  });

  it('一覧から消えていても、接続先があればアプリ側で付け直す（常に固定）', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncDisnansPlace('http://h:8080', places, store)!;
    places.list = places.list.filter((p) => p.id !== id);
    const nextId = syncDisnansPlace('http://other:8100/disnans', places, store);
    expect(nextId).not.toBeNull();
    expect(places.list).toEqual([{ id: nextId, name: 'Disnans', url: 'smb://other/disnans/' }]);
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
    expect(readFileServerId(store)).toBe(id);
  });

  it('利用者が外したら、足し直さない', () => {
    const places = fakePlaces();
    const store = fakeStore();
    syncFileServerPlace(server, places, store);
    places.list = [];
    expect(syncFileServerPlace(server, places, store)).toBeNull();
    expect(places.list).toEqual([]);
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

  it('接続先が無ければ何もしない', () => {
    const places = fakePlaces();
    expect(syncFileServerPlace(null, places, fakeStore())).toBeNull();
    expect(places.list).toEqual([]);
  });
});
