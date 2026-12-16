import { afterEach, describe, expect, it, vi } from 'vitest';
import { FsError } from './fs/types';
import { createNetworkJumpIndex, type NetworkJumpTarget } from './networkJumpIndex';

const web = { id: 'web', url: 'https://nas.example/dav/' };
const smb = { id: 'smb', url: 'smb://nas.example/share/' };
const noWait = async () => {};
const flush = async (n = 40) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

afterEach(() => vi.restoreAllMocks());

describe('ネットワークのフォルダのインデックス', () => {
  it('明示した場所だけを浅い順に読み、直下ではない応答や隠しフォルダは辿らない', async () => {
    const list = vi.fn(async (_p: NetworkJumpTarget, dir: string) => dir === '' ? ['Docs', 'docs', '.hidden', '../other', 'x/y', 'x\\y', 'Docs'] : dir === 'Docs' ? ['Docs/Project'] : []);
    const index = createNetworkJumpIndex(list, () => {}, noWait);
    index.setTargets([web]);
    expect(index.folders()).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    index.refresh();
    await flush();
    expect(list.mock.calls).toEqual([[web, ''], [web, 'Docs'], [web, 'docs'], [web, 'Docs/Project']]);
    expect(index.folders()).toEqual(['Docs', 'docs', 'Docs/Project'].map((dir) => ({ place: web.id, dir })));
    index.refresh();
    index.folders();
    expect(list).toHaveBeenCalledTimes(4);
  });

  it('読み込み中に接続先が変わっても、古い結果を公開せず 1 並列のままにする', async () => {
    const calls: { url: string; dir: string; resolve: (paths: string[]) => void }[] = [];
    const index = createNetworkJumpIndex(({ url }, dir) => new Promise((resolve) => calls.push({ url, dir, resolve })), () => {}, noWait);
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
    expect(index.folders()).toEqual([{ place: web.id, dir: 'new' }]);
    index.setTargets([]);
    expect(index.folders()).toEqual([]);
  });

  it('再検査で改名を反映し、権限を失った範囲や切断した接続先は出さない', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let recheck = false;
    let offline = false;
    const index = createNetworkJumpIndex(async (_p, dir) => {
      if (offline) throw new FsError('offline', 'offline');
      if (!dir) return [recheck ? 'new' : 'old', 'private'];
      if (dir === 'private') {
        if (recheck) throw new FsError('denied', 'denied');
        return ['private/child'];
      }
      return [];
    }, () => {}, noWait);
    index.setTargets([smb]);
    index.refresh();
    await flush();
    expect(index.folders().map(({ dir }) => dir)).toEqual(['old', 'private', 'private/child']);
    recheck = true;
    now += 6 * 60_000;
    index.refresh();
    await flush();
    expect(index.folders().map(({ dir }) => dir)).toEqual(['new']);
    offline = true;
    now += 2 * 60_000;
    index.refresh();
    await flush();
    expect(index.folders()).toEqual([]);
  });

  it('深さと件数を制限する', async () => {
    const chain = vi.fn(async (_p: NetworkJumpTarget, dir: string) => [dir === '' ? 'd' : `${dir}/d`]);
    const deep = createNetworkJumpIndex(chain, () => {}, noWait);
    deep.setTargets([web]);
    deep.refresh();
    await flush(100);
    expect(chain).toHaveBeenCalledTimes(17);
    const wide = createNetworkJumpIndex(async (_p, dir) => dir === '' ? Array.from({ length: 900 }, (_, i) => `d${i}`) : [], () => {}, noWait);
    wide.setTargets([web]);
    wide.refresh();
    await flush(1500);
    expect(wide.folders()).toHaveLength(511);
  });
});
