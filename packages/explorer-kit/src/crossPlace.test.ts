// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { crossTransfer, type CrossSource } from './crossPlace';
import type { DirIndexLike, Entry, ExplorerApi } from './types';

const file = (path: string): Entry => ({ name: path.split('/').pop()!, path, kind: 'file', size: 1, modified: 1, mime: null });
const dir = (path: string): Entry => ({ name: path.split('/').pop()!, path, kind: 'dir', size: 0, modified: 1, mime: null });

type Spy = ReturnType<typeof vi.fn>;
function index(): DirIndexLike & { invalidate: Spy } {
  const invalidate: Spy = vi.fn();
  return { state: () => undefined, ensure: () => {}, invalidate: invalidate as Spy & ((changed: string) => void) };
}

type SpyApi = ExplorerApi & Record<string, Spy>;
function source(tree: Record<string, Entry[]>, opts: { trash?: boolean } = {}): CrossSource & { api: SpyApi } {
  const api = {
    // 一覧（隠しファイルを除く）と、全部の一覧（隠しファイルも）
    list: vi.fn(async (p: string) => (tree[p] ?? []).filter((e) => !e.name.startsWith('.'))),
    listAll: vi.fn(async (p: string) => tree[p] ?? []),
    trash: vi.fn(async () => ({ id: 't', original_path: '', kind: 'file', size: 0, deleted_at: 0 })),
    remove: vi.fn(async () => {}),
  } as unknown as SpyApi;
  return { api, urls: { href: (e) => e.path, readUrl: (e) => `src:${e.path}`, thumbUrl: () => null, pdfSource: () => null }, index: index(), trash: opts.trash ?? true };
}

function dest(existing: Entry[] = []): { api: SpyApi; mkdirs: string[]; index: ReturnType<typeof index>; sent: Map<string, string> } {
  const mkdirs: string[] = [];
  const sent = new Map<string, string>();
  const api = {
    list: vi.fn(async () => existing),
    mkdir: vi.fn(async (p: string) => {
      mkdirs.push(p);
      return dir(p);
    }),
    upload: vi.fn((p: string, f: Blob) => ({ promise: f.text().then((t) => sent.set(p, t)), abort: () => {} })),
  } as unknown as SpyApi;
  return { api, mkdirs, index: index(), sent };
}

const read = async (url: string): Promise<Blob> => new Blob([url]);

describe('置き場所をまたぐ貼り付け', () => {
  it('ファイルは中身を読んで送る。フォルダは作ってから、隠しファイルも含めて中身を運ぶ', async () => {
    const from = source({ '': [file('a.txt'), dir('d')], d: [file('d/b.txt'), file('d/.env'), dir('d/e')], 'd/e': [file('d/e/c.txt')] });
    const to = dest();
    const r = await crossTransfer({ op: 'copy', items: [{ path: 'a.txt', kind: 'file' }, { path: 'd', kind: 'dir' }], destDir: 'up', from, to, errorText: String, read });
    expect(r).toEqual({ done: ['a.txt', 'd'], skipped: [], failed: [] });
    expect(to.mkdirs).toEqual(['up/d', 'up/d/e']);
    expect([...to.sent]).toEqual([
      ['up/a.txt', 'src:a.txt'],
      ['up/d/b.txt', 'src:d/b.txt'],
      ['up/d/.env', 'src:d/.env'],
      ['up/d/e/c.txt', 'src:d/e/c.txt'],
    ]);
    expect(from.api.trash).not.toHaveBeenCalled();
    expect(to.index.invalidate).toHaveBeenCalledWith('up/d');
  });

  it('同名があるものは運ばない（上書きしない）', async () => {
    const from = source({ '': [file('a.txt'), file('b.txt')] });
    const to = dest([file('up/a.txt')]);
    const r = await crossTransfer({ op: 'copy', items: [{ path: 'a.txt', kind: 'file' }, { path: 'b.txt', kind: 'file' }], destDir: 'up', from, to, errorText: String, read });
    expect(r.skipped).toEqual(['a.txt']);
    expect(r.done).toEqual(['b.txt']);
    expect([...to.sent.keys()]).toEqual(['up/b.txt']);
  });

  it('切り取りは、運び終えたものだけ元から消す（ゴミ箱があればゴミ箱、無ければ完全に削除）。運べなかったものは残す', async () => {
    const from = source({ '': [file('a.txt'), file('bad.txt')] });
    const to = dest();
    const failing = async (url: string): Promise<Blob> => {
      if (url.includes('bad')) throw new Error('読めませんでした');
      return new Blob([url]);
    };
    const r = await crossTransfer({ op: 'move', items: [{ path: 'a.txt', kind: 'file' }, { path: 'bad.txt', kind: 'file' }], destDir: '', from, to, errorText: (e) => (e as Error).message, read: failing });
    expect(r.done).toEqual(['a.txt']);
    expect(r.failed).toEqual([{ path: 'bad.txt', message: '読めませんでした' }]);
    expect(from.api.trash).toHaveBeenCalledTimes(1);
    expect(from.api.trash).toHaveBeenCalledWith('a.txt');
    expect(from.index.invalidate).toHaveBeenCalledWith('a.txt');

    const remote = source({ '': [file('a.txt')] }, { trash: false });
    await crossTransfer({ op: 'move', items: [{ path: 'a.txt', kind: 'file' }], destDir: '', from: remote, to: dest(), errorText: String, read });
    expect(remote.api.remove).toHaveBeenCalledWith('a.txt');
    expect(remote.api.trash).not.toHaveBeenCalled();
  });
});
