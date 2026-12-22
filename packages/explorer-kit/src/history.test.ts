import { describe, expect, it } from 'vitest';
import { copyEntry, createEntry, crossCopyEntry, crossMoveEntry, ExplorerHistory, moveEntry, trashEntry } from './history';
import { readTree } from './placeOps';
import type { CrossSource } from './crossPlace';
import type { Entry, ExplorerApi } from './types';

/** 呼ばれた操作を記録する、偽の置き場所 */
function fakeApi(opts: { failMove?: (from: string, to: string) => boolean } = {}) {
  const log: string[] = [];
  let id = 0;
  return {
    log,
    async stat(path: string) {
      return { name: path.split('/').pop()!, path, kind: 'file' as const, size: 1, modified: 1, mime: null };
    },
    async move(from: string, to: string) {
      if (opts.failMove?.(from, to)) throw new Error('同じ名前があります');
      log.push(`move ${from} -> ${to}`);
      return {} as never;
    },
    async copy(from: string, to: string) {
      log.push(`copy ${from} -> ${to}`);
      return {} as never;
    },
    async trash(path: string) {
      log.push(`trash ${path}`);
      return { id: `t${++id}`, original_path: path, kind: 'file', size: 0, deleted_at: 0 } as never;
    },
    async restore(tid: string) {
      log.push(`restore ${tid}`);
      return {} as never;
    },
  };
}

describe('ExplorerHistory', () => {
  it('積んだ順に、元に戻す・やり直す。新しい操作を積むと、やり直しは消える', async () => {
    const h = new ExplorerHistory();
    const api = fakeApi();
    h.push(moveEntry(api, [{ from: 'a', to: 'b' }]));
    h.push(moveEntry(api, [{ from: 'c', to: 'd' }]));
    expect(h.undoLabel).toBe('名前の変更: c');
    expect(await h.undo()).toBe('名前の変更: c');
    expect(await h.undo()).toBe('名前の変更: a');
    expect(await h.undo()).toBeNull();
    expect(api.log).toEqual(['move d -> c', 'move b -> a']);
    expect(h.canRedo).toBe(true);
    expect(await h.redo()).toBe('名前の変更: a');
    expect(api.log.at(-1)).toBe('move a -> b');
    h.push(moveEntry(api, [{ from: 'x/e', to: 'y/e' }]));
    expect(h.canRedo).toBe(false);
    expect(h.undoLabel).toBe('移動: e');
  });

  it('失敗したら、その操作は履歴に残したまま、理由を投げる', async () => {
    const h = new ExplorerHistory();
    const api = fakeApi({ failMove: (from) => from === 'b' });
    h.push(moveEntry(api, [{ from: 'a', to: 'b' }]));
    await expect(h.undo()).rejects.toThrow('同じ名前があります');
    expect(h.canUndo).toBe(true);
    expect(h.canRedo).toBe(false);
  });

  it('上限（100 件）を超えたら、古いものから捨てる', async () => {
    const h = new ExplorerHistory();
    const api = fakeApi();
    for (let i = 0; i < 105; i++) h.push(moveEntry(api, [{ from: `a${i}`, to: `b${i}` }]));
    let n = 0;
    while (await h.undo()) n++;
    expect(n).toBe(100);
  });
});

describe('操作ごとの履歴', () => {
  it('複数の移動は、逆の順に戻し、元の順にやり直す。1 件失敗しても、残りは続ける', async () => {
    const api = fakeApi({ failMove: (from) => from === 'b1' });
    const e = moveEntry(api, [
      { from: 'a1', to: 'b1' },
      { from: 'a2', to: 'b2' },
    ]);
    expect(e.label).toBe('移動: 2 件');
    await expect(e.undo()).rejects.toThrow('同じ名前があります');
    expect(api.log).toEqual(['move b2 -> a2']);
    // Only what was undone is redone (a1 never left b1).
    await e.redo();
    expect(api.log.slice(1)).toEqual(['move a2 -> b2']);
  });

  it('コピーは、元に戻すとコピーをゴミ箱へ入れ、やり直しは、入れたコピーを戻す', async () => {
    const api = fakeApi();
    const e = copyEntry(api, [{ from: 'a.txt', to: 'b/a.txt', snapshot: (await readTree(api as unknown as ExplorerApi, 'b/a.txt'))! }]);
    expect(e.label).toBe('ペースト: a.txt');
    await e.undo();
    await e.redo();
    expect(api.log).toEqual(['trash b/a.txt', 'restore t1']);
    // 続けて元に戻すと、もう一度ゴミ箱へ
    await e.undo();
    expect(api.log.at(-1)).toBe('trash b/a.txt');
  });

  it('ゴミ箱へ移したものは、元に戻すと戻す。やり直すと、もう一度ゴミ箱へ入れる（番号は新しくなる）', async () => {
    const api = fakeApi();
    const e = trashEntry(api, [{ path: 'a.txt', id: 'old' }]);
    expect(e.label).toBe('ゴミ箱へ移動: a.txt');
    await e.undo();
    await e.redo();
    await e.undo();
    expect(api.log).toEqual(['restore old', 'trash a.txt', 'restore t1']);
  });

  it('新しいファイルは、元に戻すとゴミ箱へ入れ、やり直すと戻す', async () => {
    const api = fakeApi();
    const e = createEntry(api, 'docs/new.txt', 'file', undefined, { snapshot: (await readTree(api as unknown as ExplorerApi, 'docs/new.txt'))! });
    expect(e.label).toBe('新しいファイル: new.txt');
    await expect(e.redo()).rejects.toThrow();
    await e.undo();
    await e.redo();
    expect(api.log).toEqual(['trash docs/new.txt', 'restore t1']);
    expect(createEntry(api, 'd/x', 'dir').label).toBe('新しいフォルダ: x');
  });

  it('変わったパスは、知らせる', async () => {
    const api = fakeApi();
    const changed: string[] = [];
    const e = moveEntry(api, [{ from: 'a', to: 'b' }], (p) => changed.push(p));
    await e.undo();
    expect(changed).toEqual(['b', 'a']);
  });
});

function memoryPlace(initial: Record<string, string>, opts: { trash?: boolean; trashReturnsEmptyId?: boolean } = {}) {
  const files = new Map(Object.entries(initial));
  const trashBin = new Map<string, { path: string; body: string }>();
  const log: string[] = [];
  const invalidated: string[] = [];
  let seq = 0;
  const entryOf = (path: string): Entry => ({ name: path.split('/').pop()!, path, kind: 'file', size: files.get(path)?.length ?? 0, modified: 1, mime: null });
  const parent = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
  const api = {
    async list(dir: string) {
      return [...files.keys()].filter((p) => parent(p) === dir).map(entryOf);
    },
    async listAll(dir: string) {
      return [...files.keys()].filter((p) => parent(p) === dir).map(entryOf);
    },
    async mkdir(path: string) {
      log.push(`mkdir ${path}`);
      return entryOf(path);
    },
    upload(path: string, file: Blob) {
      const promise = file.text().then((body) => {
        if (files.has(path)) throw Object.assign(new Error('exists'), { code: 'exists' });
        files.set(path, body);
        log.push(`upload ${path}`);
        return entryOf(path);
      });
      return { promise, abort: () => {} };
    },
    async trash(path: string) {
      const body = files.get(path);
      if (body === undefined) throw Object.assign(new Error('not_found'), { code: 'not_found' });
      files.delete(path);
      const id = opts.trashReturnsEmptyId ? '' : `t${++seq}`;
      if (id !== '') trashBin.set(id, { path, body });
      log.push(`trash ${path}`);
      return { id, original_path: path, kind: 'file' as const, size: body.length, deleted_at: 0 };
    },
    async restore(id: string) {
      const item = trashBin.get(id);
      if (!item) throw Object.assign(new Error('missing in trash'), { code: 'not_found' });
      if (files.has(item.path)) {
        const name = item.path.split('/').pop()!;
        throw Object.assign(new Error(`「${name}」は元の場所に同じ名前があるため、戻せません`), { code: 'exists' });
      }
      trashBin.delete(id);
      files.set(item.path, item.body);
      log.push(`restore ${id}`);
      return entryOf(item.path);
    },
    async remove(path: string) {
      if (!files.has(path)) throw Object.assign(new Error('not_found'), { code: 'not_found' });
      files.delete(path);
      log.push(`remove ${path}`);
    },
  } as unknown as ExplorerApi;
  const source: CrossSource = {
    api,
    urls: { href: (e) => e.path, readUrl: (e) => e.path, thumbUrl: () => null, pdfSource: () => null },
    index: { state: () => undefined, ensure: () => {}, invalidate: (p) => invalidated.push(p) },
    trash: opts.trash ?? true,
  };
  const read = async (url: string): Promise<Blob> => {
    const body = files.get(url);
    if (body === undefined) throw new Error(`missing: ${url}`);
    return new Blob([body]);
  };
  return { files, trashBin, log, invalidated, source, read };
}

describe('cross-place history entries', () => {
  it('crossCopyEntry undoes by trashing only the destination copy and redoes by restoring from trash', async () => {
    const share = memoryPlace({ 'sub/a.txt': 'from-share' }, { trash: false });
    const local = memoryPlace({ 'dl/a.txt': 'from-share' }, { trash: true });
    const e = crossCopyEntry(
      { from: share.source, to: local.source, errorText: (err) => (err as Error).message, read: share.read },
      [{ item: { path: 'sub/a.txt', kind: 'file' }, name: 'a.txt', to: 'dl/a.txt', snapshot: (await readTree(local.source.api, 'dl/a.txt'))! }],
    );
    expect(e.label).toBe('ペースト: a.txt');
    await e.undo();
    expect(local.files.has('dl/a.txt')).toBe(false);
    expect(share.files.get('sub/a.txt')).toBe('from-share');
    expect(share.log).toEqual([]);
    await e.redo();
    expect(local.files.get('dl/a.txt')).toBe('from-share');
    expect(local.log).toEqual(['trash dl/a.txt', 'restore t1']);
    expect(share.log).toEqual([]);
  });

  it('crossCopyEntry redo falls back to re-copying when trash returned no id and refuses to overwrite', async () => {
    const share = memoryPlace({ 'a.txt': 'src' }, { trash: false });
    const local = memoryPlace({ 'dl/a.txt': 'src' }, { trash: true, trashReturnsEmptyId: true });
    const e = crossCopyEntry(
      { from: share.source, to: local.source, errorText: (err) => (err as Error).message, read: share.read },
      [{ item: { path: 'a.txt', kind: 'file' }, name: 'a.txt', to: 'dl/a.txt', snapshot: (await readTree(local.source.api, 'dl/a.txt'))! }],
    );
    await e.undo();
    expect(local.files.has('dl/a.txt')).toBe(false);
    local.files.set('dl/a.txt', 'other');
    await expect(e.redo()).rejects.toThrow('「a.txt」は同じ名前があるため、やり直せません');
    expect(local.files.get('dl/a.txt')).toBe('other');
    local.files.delete('dl/a.txt');
    await e.redo();
    expect(local.files.get('dl/a.txt')).toBe('src');
  });

  it('crossMoveEntry undoes share-to-local cut-paste by moving back and trashing destination, then redoes cleanly', async () => {
    const share = memoryPlace({}, { trash: false });
    const local = memoryPlace({ 'dl/a.txt': 'moved' }, { trash: true });
    const read = async (url: string): Promise<Blob> => {
      const body = local.files.get(url) ?? share.files.get(url);
      if (body === undefined) throw new Error(`missing: ${url}`);
      return new Blob([body]);
    };
    const e = crossMoveEntry(
      { from: share.source, to: local.source, errorText: (err) => (err as Error).message, read },
      [{ item: { path: 'sub/a.txt', kind: 'file' }, name: 'a.txt', to: 'dl/a.txt' }],
    );
    await e.undo();
    expect(share.files.get('sub/a.txt')).toBe('moved');
    expect(local.files.has('dl/a.txt')).toBe(false);
    expect(local.log).toEqual(['trash dl/a.txt']);
    await e.redo();
    expect(local.files.get('dl/a.txt')).toBe('moved');
    expect(share.files.has('sub/a.txt')).toBe(false);
    expect(local.log).toEqual(['trash dl/a.txt', 'restore t1']);
    expect(share.log).toEqual(['upload sub/a.txt', 'remove sub/a.txt']);
  });

  it('crossMoveEntry stops without overwriting or deleting destination when original path has a collision', async () => {
    const share = memoryPlace({ 'sub/a.txt': 'new-at-origin' }, { trash: false });
    const local = memoryPlace({ 'dl/a.txt': 'moved' }, { trash: true });
    const e = crossMoveEntry(
      { from: share.source, to: local.source, errorText: (err) => (err as Error).message, read: local.read },
      [{ item: { path: 'sub/a.txt', kind: 'file' }, name: 'a.txt', to: 'dl/a.txt' }],
    );
    await expect(e.undo()).rejects.toThrow('「a.txt」は元の場所に同じ名前があるため、戻せません');
    expect(share.files.get('sub/a.txt')).toBe('new-at-origin');
    expect(local.files.get('dl/a.txt')).toBe('moved');
    expect(local.log).toEqual([]);
  });

  it('crossMoveEntry undoes local-to-share cut-paste via source trash id and stops on collision or missing destination', async () => {
    const local = memoryPlace({}, { trash: true });
    local.trashBin.set('orig-1', { path: 'docs/a.txt', body: 'orig' });
    const share = memoryPlace({ 'up/a.txt': 'orig' }, { trash: false });
    const e = crossMoveEntry(
      { from: local.source, to: share.source, errorText: (err) => (err as Error).message, read: (url) => local.files.has(url) ? local.read(url) : share.read(url) },
      [{ item: { path: 'docs/a.txt', kind: 'file' }, name: 'a.txt', to: 'up/a.txt', trashId: 'orig-1', snapshot: (await readTree(share.source.api, 'up/a.txt'))!, sourceSnapshot: (await readTree(share.source.api, 'up/a.txt'))! }],
    );
    // Collision on local original stops without removing share copy.
    local.files.set('docs/a.txt', 'other');
    await expect(e.undo()).rejects.toThrow('「a.txt」は元の場所に同じ名前があるため、戻せません');
    expect(local.files.get('docs/a.txt')).toBe('other');
    expect(share.files.get('up/a.txt')).toBe('orig');
    local.files.delete('docs/a.txt');

    // Missing share copy stops without restoring local trash.
    share.files.delete('up/a.txt');
    await expect(e.undo()).rejects.toThrow('「a.txt」が移動先に見つからないため、戻せません');
    expect(local.files.has('docs/a.txt')).toBe(false);
    share.files.set('up/a.txt', 'orig');

    // Happy path restores local original and removes share copy.
    await e.undo();
    expect(local.files.get('docs/a.txt')).toBe('orig');
    expect(share.files.has('up/a.txt')).toBe(false);
  });

  it('crossMoveEntry falls back to crossTransfer when source trash entry was emptied', async () => {
    const local = memoryPlace({}, { trash: true });
    const share = memoryPlace({ 'up/a.txt': 'from-share' }, { trash: false });
    const e = crossMoveEntry(
      { from: local.source, to: share.source, errorText: (err) => (err as Error).message, read: (url) => local.files.has(url) ? local.read(url) : share.read(url) },
      [{ item: { path: 'docs/a.txt', kind: 'file' }, name: 'a.txt', to: 'up/a.txt', trashId: 'emptied', snapshot: (await readTree(share.source.api, 'up/a.txt'))! }],
    );
    await e.undo();
    expect(local.files.get('docs/a.txt')).toBe('from-share');
    expect(share.files.has('up/a.txt')).toBe(false);
  });

  it('crossMoveEntry handles share-to-share cut-paste and preserves renamed original names', async () => {
    const shareA = memoryPlace({}, { trash: false });
    const shareB = memoryPlace({ 'dst/renamed.txt': 'data' }, { trash: false });
    const read = async (url: string): Promise<Blob> => {
      const body = shareB.files.get(url) ?? shareA.files.get(url);
      if (body === undefined) throw new Error(`missing: ${url}`);
      return new Blob([body]);
    };
    const e = crossMoveEntry(
      { from: shareA.source, to: shareB.source, errorText: (err) => (err as Error).message, read },
      [{ item: { path: 'src/original.txt', kind: 'file', name: 'renamed.txt' }, name: 'renamed.txt', to: 'dst/renamed.txt' }],
    );
    await e.undo();
    expect(shareA.files.get('src/original.txt')).toBe('data');
    expect(shareB.files.has('dst/renamed.txt')).toBe(false);
    await e.redo();
    expect(shareB.files.get('dst/renamed.txt')).toBe('data');
    expect(shareA.files.has('src/original.txt')).toBe(false);
  });

  it('crossMoveEntry skips items already moved back when retrying a partially failed batch undo', async () => {
    const share = memoryPlace({ 'a.txt': 'existing' }, { trash: false });
    const local = memoryPlace({ 'dl/a.txt': 'A', 'dl/b.txt': 'B' }, { trash: true });
    const read = async (url: string): Promise<Blob> => {
      const body = local.files.get(url) ?? share.files.get(url);
      if (body === undefined) throw new Error(`missing: ${url}`);
      return new Blob([body]);
    };
    const e = crossMoveEntry(
      { from: share.source, to: local.source, errorText: (err) => (err as Error).message, read },
      [
        { item: { path: 'a.txt', kind: 'file' }, name: 'a.txt', to: 'dl/a.txt' },
        { item: { path: 'b.txt', kind: 'file' }, name: 'b.txt', to: 'dl/b.txt' },
      ],
    );
    await expect(e.undo()).rejects.toThrow('「a.txt」は元の場所に同じ名前があるため、戻せません');
    expect(share.files.get('b.txt')).toBe('B');
    expect(local.files.has('dl/b.txt')).toBe(false);
    expect(local.files.get('dl/a.txt')).toBe('A');

    // Clear the collision and retry: b.txt must not fail as colliding with itself.
    share.files.delete('a.txt');
    await e.undo();
    expect(share.files.get('a.txt')).toBe('A');
    expect(share.files.get('b.txt')).toBe('B');
    expect(local.files.has('dl/a.txt')).toBe(false);
  });
});
