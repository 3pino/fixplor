import { afterEach, describe, expect, it, vi } from 'vitest';
import { FsError } from './fs/types';
import { createNetworkJumpIndex, type KeptNetworkPlace, type NetworkJumpStore, type NetworkJumpTarget } from './networkJumpIndex';
import { createNetworkJumpStore } from './networkJumpStore';

const web = { id: 'web', url: 'https://nas.example/dav/' };
const smb = { id: 'smb', url: 'smb://nas.example/share/' };
const noWait = async () => {};
const listing = (dirs: string[] = [], files: string[] = []) => ({ dirs, files });
const dirsOf = (index: ReturnType<typeof createNetworkJumpIndex>) => index.find([''], true, () => '').map(({ place, path }) => ({ place, dir: path }));
const flush = async (n = 40) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

/** Stands for the Rust side: what is kept outlives an index, as it outlives a window */
function memoryStore() {
  const kept = new Map<string, KeptNetworkPlace>();
  const store: NetworkJumpStore = {
    load: async () => Object.fromEntries(kept),
    put: (id, place) => void (place ? kept.set(id, place) : kept.delete(id)),
  };
  return { kept, store };
}

/** An index which has read `web` once, and left it in the store */
async function readOnce(store: NetworkJumpStore, target: NetworkJumpTarget = web) {
  const index = createNetworkJumpIndex(async (_p, dir) => (dir === '' ? listing(['old'], ['a.txt']) : listing()), () => {}, noWait, store);
  index.setTargets([target]);
  index.refresh();
  await flush();
  return index;
}

afterEach(() => vi.restoreAllMocks());

describe('ネットワークのフォルダのインデックス', () => {
  it('明示した場所だけを浅い順に読み、直下ではない応答や隠しフォルダは辿らない', async () => {
    const list = vi.fn(async (_p: NetworkJumpTarget, dir: string) => dir === '' ? listing(['Docs', 'docs', '.hidden', '../other', 'x/y', 'x\\y', 'Docs'], ['one.txt']) : dir === 'Docs' ? listing(['Docs/Project'], ['Docs/two.txt']) : listing());
    const index = createNetworkJumpIndex(list, () => {}, noWait);
    index.setTargets([web]);
    expect(dirsOf(index)).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    index.refresh();
    await flush();
    expect(list.mock.calls).toEqual([[web, ''], [web, 'Docs'], [web, 'docs'], [web, 'Docs/Project']]);
    expect(dirsOf(index)).toEqual(['Docs', 'docs', 'Docs/Project'].map((dir) => ({ place: web.id, dir })));
    expect(index.find(['txt'], false, () => '')).toEqual(['one.txt', 'Docs/two.txt'].map((path) => ({ place: web.id, path, file: true })));
    expect(index.find(['txt'], true, () => '')).toEqual([]);
    index.refresh();
    dirsOf(index);
    expect(list).toHaveBeenCalledTimes(4);
  });

  it('読み込み中に接続先が変わっても、古い結果を公開せず 1 並列のままにする', async () => {
    const calls: { url: string; dir: string; resolve: (paths: string[]) => void }[] = [];
    const index = createNetworkJumpIndex(({ url }, dir) => new Promise((resolve) => calls.push({ url, dir, resolve: (paths) => resolve(listing(paths)) })), () => {}, noWait);
    index.setTargets([web, smb]);
    index.refresh();
    expect(calls).toHaveLength(1);
    const next = { id: web.id, url: 'https://other.example/' };
    index.setTargets([next]);
    index.refresh();
    expect(calls).toHaveLength(1);
    calls[0].resolve(['old']);
    await flush();
    expect(calls[1]).toMatchObject({ url: next.url, dir: '' });
    calls[1].resolve(['new']);
    await flush();
    calls[2].resolve([]);
    await flush();
    expect(dirsOf(index)).toEqual([{ place: web.id, dir: 'new' }]);
    index.setTargets([]);
    expect(dirsOf(index)).toEqual([]);
  });

  it('再検査で改名を反映し、権限を失った範囲は出さない。つながらない接続先は、前の分のまま', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let recheck = false;
    let offline = false;
    const index = createNetworkJumpIndex(async (_p, dir) => {
      if (offline) throw new FsError('offline', 'offline');
      if (!dir) return listing([recheck ? 'new' : 'old', 'private']);
      if (dir === 'private') {
        if (recheck) throw new FsError('denied', 'denied');
        return listing(['private/child'], ['private/secret.txt']);
      }
      return listing();
    }, () => {}, noWait);
    index.setTargets([smb]);
    index.refresh();
    await flush();
    expect(dirsOf(index).map(({ dir }) => dir)).toEqual(['old', 'private', 'private/child']);
    expect(index.find(['secret'], false, () => '')).toHaveLength(1);
    recheck = true;
    now += 6 * 60_000;
    index.refresh();
    await flush();
    expect(dirsOf(index).map(({ dir }) => dir)).toEqual(['new']);
    expect(index.find(['secret'], false, () => '')).toEqual([]);
    offline = true;
    now += 2 * 60_000;
    index.refresh();
    await flush();
    expect(dirsOf(index).map(({ dir }) => dir)).toEqual(['new']);
  });

  it('接続に失敗しても前の分で探せて、残した分も消えない。次に読み終えたときに置き換える', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { kept, store } = memoryStore();
    (await readOnce(store)).stop();
    for (const code of ['offline', 'auth', 'tls', 'cert_changed', 'io'] as const) {
      now += 6 * 60_000;
      const down = vi.fn(async (): Promise<ReturnType<typeof listing>> => { throw new FsError(code, code); });
      const next = createNetworkJumpIndex(down, () => {}, noWait, store);
      next.setTargets([web]);
      await flush();
      next.refresh();
      await flush();
      expect(down).toHaveBeenCalledTimes(1);
      expect(dirsOf(next)).toEqual([{ place: web.id, dir: 'old' }]);
      expect(next.find(['txt'], false, () => '')).toHaveLength(1);
      expect(next.has(web.id, web.url, 'old')).toBe(true);
      expect(kept.get(web.id)).toEqual({ url: web.url, dirs: ['old'], files: ['a.txt'], partial: false, until: now + 60_000 });
      next.stop();
    }
    now += 6 * 60_000;
    const back = createNetworkJumpIndex(async (_p, dir) => (dir === '' ? listing(['new']) : listing()), () => {}, noWait, store);
    back.setTargets([web]);
    await flush();
    back.refresh();
    await flush();
    expect(dirsOf(back)).toEqual([{ place: web.id, dir: 'new' }]);
    expect(kept.get(web.id)).toMatchObject({ dirs: ['new'], files: [] });
  });

  it('読み直しの途中で切れたら、途中の結果には置き換えない', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let cut: 'offline' | 'io' | null = null;
    const { kept, store } = memoryStore();
    const index = createNetworkJumpIndex(async (_p, dir) => {
      if (dir === '') return listing(cut ? ['b', 'a', 'c'] : ['a', 'b'], cut ? ['top2.txt'] : ['top.txt']);
      if (dir === 'b' && cut) throw new FsError(cut, cut);
      return dir === 'a' || dir === 'b' ? listing([`${dir}/sub`], [`${dir}/in.txt`]) : listing();
    }, () => {}, noWait, store);
    index.setTargets([smb]);
    index.refresh();
    await flush();
    const before = ['a', 'b', 'a/sub', 'b/sub'];
    expect(dirsOf(index).map(({ dir }) => dir)).toEqual(before);

    // つながりが切れた: 全部を前のまま
    cut = 'offline';
    now += 6 * 60_000;
    index.refresh();
    await flush();
    expect(dirsOf(index).map(({ dir }) => dir)).toEqual(before);
    expect(kept.get(smb.id)).toMatchObject({ dirs: before, files: ['top.txt', 'a/in.txt', 'b/in.txt'] });

    // フォルダ 1 つだけの一時的な失敗: その下は前の分を引き継ぎ、他は新しくする
    cut = 'io';
    now += 2 * 60_000;
    index.refresh();
    await flush();
    expect(dirsOf(index).map(({ dir }) => dir).sort()).toEqual(['a', 'a/sub', 'b', 'b/sub', 'c']);
    expect(index.find(['txt'], false, () => '').map((h) => h.path).sort()).toEqual(['a/in.txt', 'b/in.txt', 'top2.txt']);
  });

  it('はじめての読み込みで切れたら、途中の分は残さない', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 300));
    const { kept, store } = memoryStore();
    const index = createNetworkJumpIndex(async (_p, dir) => {
      if (dir === '') return listing(['a']);
      throw new FsError('offline', 'offline');
    }, () => {}, noWait, store);
    index.setTargets([web]);
    index.refresh();
    await flush();
    expect(dirsOf(index)).toEqual([]);
    expect(kept.get(web.id)).toMatchObject({ dirs: [], files: [] });
  });

  it('つながらないと分かっている間は、読まずに前の分で探す', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { kept, store } = memoryStore();
    (await readOnce(store)).stop();
    now += 6 * 60_000;
    const list = vi.fn(async (_p: NetworkJumpTarget, _dir: string) => listing());
    const next = createNetworkJumpIndex(list, () => {}, noWait, store);
    next.setTargets([{ ...web, held: true }]);
    await flush();
    next.refresh();
    await flush();
    expect(list).not.toHaveBeenCalled();
    expect(next.building()).toBe(false);
    expect(dirsOf(next)).toEqual([{ place: web.id, dir: 'old' }]);
    expect(kept.get(web.id)).toMatchObject({ dirs: ['old'], files: ['a.txt'] });
    next.setTargets([web]);
    next.refresh();
    await flush();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('次のウィンドウは、読み直す前から前の結果で探せる。古くなっていれば裏で読み、終わるまで前の結果を出す', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { store } = memoryStore();
    (await readOnce(store)).stop();
    const calls: ((dirs: string[]) => void)[] = [];
    const list = vi.fn((_p: NetworkJumpTarget, dir: string) => (dir === '' ? new Promise<ReturnType<typeof listing>>((resolve) => calls.push((dirs) => resolve(listing(dirs)))) : Promise.resolve(listing())));
    const changed = vi.fn();
    const next = createNetworkJumpIndex(list, changed, noWait, store);
    next.setTargets([web]);
    await flush();
    expect(changed).toHaveBeenCalled();
    expect(dirsOf(next)).toEqual([{ place: web.id, dir: 'old' }]);
    expect(next.find(['txt'], false, () => '')).toHaveLength(1);
    expect(next.has(web.id, web.url, 'old')).toBe(true);
    // Read lately: not read again
    next.refresh();
    expect(list).not.toHaveBeenCalled();
    now += 6 * 60_000;
    next.refresh();
    expect(list).toHaveBeenCalledTimes(1);
    expect(next.building()).toBe(false);
    expect(dirsOf(next)).toEqual([{ place: web.id, dir: 'old' }]);
    calls[0](['old', 'added']);
    await flush();
    expect(dirsOf(next).map(({ dir }) => dir)).toEqual(['old', 'added']);
  });

  it('残した分を読む前に開いても、空の状態から読み直さない', async () => {
    const { store } = memoryStore();
    (await readOnce(store)).stop();
    const list = vi.fn(async () => listing());
    const next = createNetworkJumpIndex(list, () => {}, noWait, store);
    next.setTargets([web]);
    next.refresh();
    expect(list).not.toHaveBeenCalled();
    expect(next.building()).toBe(false);
    await flush();
    expect(list).not.toHaveBeenCalled();
    expect(dirsOf(next)).toEqual([{ place: web.id, dir: 'old' }]);
  });

  it('無効にした・接続先を変えた・捨てた置き場所の分は残さない', async () => {
    const { kept, store } = memoryStore();
    let index = await readOnce(store);
    expect([...kept.keys()]).toEqual([web.id]);
    index.setTargets([]);
    expect(kept.size).toBe(0);

    index = await readOnce(store);
    index.forget(web.id);
    expect(kept.size).toBe(0);

    // Changed while no window was open
    (await readOnce(store)).stop();
    const next = createNetworkJumpIndex(async () => listing(), () => {}, noWait, store);
    next.setTargets([{ id: web.id, url: 'https://other.example/' }]);
    await flush();
    expect(kept.size).toBe(0);
    expect(dirsOf(next)).toEqual([]);

    // Dropped while what was kept is still being read
    (await readOnce(store)).stop();
    const raced = createNetworkJumpIndex(async () => listing(), () => {}, noWait, store);
    raced.setTargets([web]);
    raced.forget(web.id);
    raced.setTargets([web]);
    await flush();
    expect(dirsOf(raced)).toEqual([]);
  });

  it('つながらないと分かったら少し待つ。一度も読めていない接続先は、次のウィンドウでも「作成中」にしない', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { kept, store } = memoryStore();
    const index = await readOnce(store);
    now += 6 * 60_000;
    index.suspend(web.id);
    index.refresh();
    expect(dirsOf(index)).toEqual([{ place: web.id, dir: 'old' }]);
    expect(kept.get(web.id)).toMatchObject({ dirs: ['old'], files: ['a.txt'] });
    index.stop();
    kept.clear();

    const list = vi.fn(async (): Promise<ReturnType<typeof listing>> => { throw new FsError('offline', 'offline'); });
    const first = createNetworkJumpIndex(list, () => {}, noWait, store);
    first.setTargets([web]);
    await flush();
    first.refresh();
    await flush();
    expect(kept.get(web.id)).toEqual({ url: web.url, dirs: [], files: [], partial: false, until: now + 60_000 });
    first.stop();

    const next = createNetworkJumpIndex(list, () => {}, noWait, store);
    next.setTargets([web]);
    await flush();
    next.refresh();
    expect(list).toHaveBeenCalledTimes(1);
    now += 2 * 60_000;
    next.refresh();
    expect(next.building()).toBe(false);
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('残す呼び出しは順に送り、前の失敗で止まらない', async () => {
    const sent: unknown[] = [];
    const done: (() => void)[] = [];
    const store = createNetworkJumpStore(<T>(cmd: string, args?: unknown) => {
      if (cmd === 'network_index_load') return Promise.resolve(null as T);
      sent.push(args);
      return new Promise<T>((_resolve, reject) => done.push(() => reject(new Error('io'))));
    });
    expect(await store.load()).toEqual({});
    store.put('a', { url: 'u', dirs: [], files: [], partial: false, until: 1 });
    store.put('a', null);
    await flush();
    expect(sent).toHaveLength(1);
    done[0]();
    await flush();
    expect(sent).toEqual([{ id: 'a', place: { url: 'u', dirs: [], files: [], partial: false, until: 1 } }, { id: 'a', place: null }]);
  });

  it('深さと件数を制限する', async () => {
    const chain = vi.fn(async (_p: NetworkJumpTarget, dir: string) => listing([dir === '' ? 'd' : `${dir}/d`]));
    const deep = createNetworkJumpIndex(chain, () => {}, noWait);
    deep.setTargets([web]);
    deep.refresh();
    await flush(100);
    expect(chain).toHaveBeenCalledTimes(17);
    expect(deep.partial()).toEqual([web.id]);
    const small = createNetworkJumpIndex(async (_p, dir) => dir === '' ? listing(['a'], ['x.txt']) : listing(), () => {}, noWait);
    small.setTargets([web]);
    small.refresh();
    await flush();
    expect(small.partial()).toEqual([]);
    const wide = createNetworkJumpIndex(async (_p, dir) => dir === '' ? listing(Array.from({ length: 900 }, (_, i) => `d${i}`), Array.from({ length: 5000 }, (_, i) => `f${i}.txt`)) : listing(), () => {}, noWait);
    wide.setTargets([web]);
    wide.refresh();
    await flush(1500);
    expect(dirsOf(wide)).toHaveLength(511);
    expect(wide.find(['txt'], false, () => '')).toHaveLength(4096);
    expect(wide.partial()).toEqual([web.id]);
  });
});
