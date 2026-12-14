import { describe, expect, it } from 'vitest';
import { DISNANS_KEY, davUrlOf, disnansUrlOf, syncDisnansPlace, type PlaceList } from './disnans';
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
    update(id: string, name: string, url: string) {
      const place = { id, name, url };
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
  it('共有フォルダの URL は、サーバーの URL の /dav/', () => {
    expect(davUrlOf('http://100.1.2.3:8080')).toBe('http://100.1.2.3:8080/dav/');
    expect(davUrlOf('http://100.1.2.3:8100/disnans/')).toBe('http://100.1.2.3:8100/disnans/dav/');
  });

  it('接続先があれば、ネットワークの場所に足す。2 回目は足さない', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncDisnansPlace('http://h:8080', places, store);
    expect(places.list).toEqual([{ id, name: 'Disnans', url: 'http://h:8080/dav/' }]);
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

  it('同じ URL の場所が先にあれば、それを使う', () => {
    const places = fakePlaces([{ id: 'mine', name: '共有', url: 'http://h:8080/dav/' }]);
    expect(syncDisnansPlace('http://h:8080', places, fakeStore())).toBe('mine');
    expect(places.list).toHaveLength(1);
  });

  it('Disnans の接続先が変わったら、足した場所の URL も変える（名前はそのまま）', () => {
    const places = fakePlaces();
    const store = fakeStore();
    const id = syncDisnansPlace('http://h:8080', places, store)!;
    places.update(id, '家の共有', places.get(id)!.url);
    expect(syncDisnansPlace('http://h:8100/disnans', places, store)).toBe(id);
    expect(places.get(id)).toEqual({ id, name: '家の共有', url: 'http://h:8100/disnans/dav/' });
    expect(JSON.parse(store.map.get(DISNANS_KEY)!)).toEqual({ id, server: 'http://h:8100/disnans' });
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
    const nextId = syncDisnansPlace('http://h:8100/disnans', places, store);
    expect(nextId).not.toBeNull();
    expect(places.list).toEqual([{ id: nextId, name: 'Disnans', url: 'http://h:8100/disnans/dav/' }]);
  });
});
