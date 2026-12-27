import { afterEach, describe, expect, it, vi } from 'vitest';
import { FsError } from './fs/types';
import { createNetworkJumpIndex, type NetworkJumpTarget } from './networkJumpIndex';

const web = { id: 'web', url: 'https://nas.example/dav/' };
const smb = { id: 'smb', url: 'smb://nas.example/share/' };
const noWait = async () => {};
const listing = (dirs: string[] = [], files: string[] = []) => ({ dirs, files });
const dirsOf = (index: ReturnType<typeof createNetworkJumpIndex>) => index.find([''], true, () => '').map(({ place, path }) => ({ place, dir: path }));
const flush = async (n = 40) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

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

  it('再検査で改名を反映し、権限を失った範囲や切断した接続先は出さない', async () => {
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
    expect(dirsOf(index)).toEqual([]);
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
