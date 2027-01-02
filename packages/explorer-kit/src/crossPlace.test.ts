// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { crossTransfer, verifyDigests, type CrossApplied, type CrossSource } from './crossPlace';
import { explorerTasks } from './stores/tasks.svelte';
import type { DirIndexLike, Entry, ExplorerApi } from './types';

const file = (path: string): Entry => ({ name: path.split('/').pop()!, path, kind: 'file', size: new Blob([`src:${path}`]).size, modified: 1, mime: null });
const dir = (path: string): Entry => ({ name: path.split('/').pop()!, path, kind: 'dir', size: 0, modified: 1, mime: null });

type Spy = ReturnType<typeof vi.fn>;
function index(): DirIndexLike & { invalidate: Spy } {
  const invalidate: Spy = vi.fn();
  return { state: () => undefined, ensure: () => {}, invalidate: invalidate as Spy & ((changed: string) => void) };
}

type SpyApi = ExplorerApi & Record<string, Spy>;
function source(tree: Record<string, Entry[]>, opts: { trash?: boolean } = {}): CrossSource & { api: SpyApi } {
  const api = {
    list: vi.fn(async (p: string) => (tree[p] ?? []).filter((e) => !e.name.startsWith('.'))),
    listAll: vi.fn(async (p: string) => tree[p] ?? []),
    trash: vi.fn(async () => ({ id: 't', original_path: '', kind: 'file', size: 0, deleted_at: 0 })),
    remove: vi.fn(async () => {}),
  } as unknown as SpyApi;
  return { api, urls: { href: (e) => e.path, readUrl: (e) => `src:${e.path}`, thumbUrl: () => null, pdfSource: () => null }, index: index(), trash: opts.trash ?? true };
}

function dest(existing: Entry[] = []): { urls: CrossSource['urls']; api: SpyApi; mkdirs: string[]; index: ReturnType<typeof index>; sent: Map<string, string> } {
  const mkdirs: string[] = [];
  const sent = new Map<string, string>();
  // What was made is listed afterwards: a cut reads it back before it removes the source.
  const made: Entry[] = [];
  const under = (d: string) => made.filter((e) => e.path.slice(0, Math.max(0, e.path.lastIndexOf('/'))) === d);
  const api = {
    list: vi.fn(async (d: string) => [...(made.some((e) => e.path === d) ? [] : existing), ...under(d)]),
    mkdir: vi.fn(async (p: string) => {
      mkdirs.push(p);
      made.push(dir(p));
      return dir(p);
    }),
    upload: vi.fn((p: string, f: Blob) => ({
      promise: f.text().then((t) => {
        sent.set(p, t);
        made.push({ ...file(p), size: f.size });
      }),
      abort: () => {},
    })),
    remove: vi.fn(async () => {}),
  } as unknown as SpyApi;
  return { api, mkdirs, index: index(), sent, urls: { ...source({}).urls, readUrl: (e) => sent.get(e.path)! } };
}

const read = async (url: string): Promise<Blob> => new Blob([url]);

describe('照合の読み取り', () => {
  it('reads a large file whole when the WebDAV relay says that the server cannot read a part', async () => {
    const size = 65 * 1024 * 1024;
    const chunk = 4 * 1024 * 1024;
    const bytes = new Uint8Array(size).fill(3);
    const sent: Uint8Array[] = [];
    for (let pos = 0; pos < size; pos += chunk) sent.push(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.subarray(pos, pos + chunk))));
    // What proxy.rs answers for a server that ignores Range, with and without a length from the server
    for (const total of [String(size), '*']) {
      const asked: (string | null)[] = [];
      vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
        const range = new Headers(init.headers).get('Range');
        asked.push(range);
        if (!range) return new Response(bytes, { status: 200 });
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
        if (from !== '0') return new Response('no part', { status: 501 });
        return new Response(bytes.subarray(0, Number(to) + 1), { status: 206, headers: { 'Content-Range': `bytes 0-${to}/${total}` } });
      });
      try {
        expect(await verifyDigests('fixdav://localhost/big', size, sent)).toBe(true);
        expect(asked.at(-1)).toBeNull();
        expect(asked).toHaveLength(total === '*' ? 2 : 3);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  }, 30_000);
});

describe('置き場所をまたぐ貼り付け', () => {
  // Shift_JIS の「テスト」
  const SJIS = [0x83, 0x65, 0x83, 0x58, 0x83, 0x67].map((b) => String.fromCodePoint(b < 0x80 ? b : 0x10fe00 + b)).join('');
  const tree = (): Record<string, Entry[]> => ({ '': [dir(SJIS)], [SJIS]: [file(`${SJIS}/${SJIS}.txt`), file(`${SJIS}/テスト.txt`)] });

  it('書けない名前は読める名前で書く。同じ名前になる 2 つは、両方運ぶ。切り取りは、揃ったことを確認してから元を消す', async () => {
    const from = source(tree());
    const to = dest();
    to.api.nameForm = 'utf16' as never;
    let applied: CrossApplied[] = [];
    const r = await crossTransfer({ op: 'move', items: [{ path: SJIS, kind: 'dir' }], destDir: 'up', from, to, errorText: String, read, onApplied: (list) => (applied = list) });
    expect(r).toEqual({ done: [SJIS], skipped: [], failed: [] });
    expect(to.mkdirs).toEqual(['up/テスト']);
    // The two files are sent at the same time, in either order
    expect([...to.sent].sort()).toEqual([['up/テスト/テスト copy.txt', `src:${SJIS}/${SJIS}.txt`], ['up/テスト/テスト.txt', `src:${SJIS}/テスト.txt`]]);
    expect([...applied[0].renamed!]).toEqual([[`${SJIS}.txt`, 'テスト copy.txt']]);
    expect(from.api.trash).toHaveBeenCalledWith(SJIS);
  });

  it('Windows・SMB へは、区切りになる `\\` などを置き換えて書く（貼り付け先の外に書かない）', async () => {
    // Shift_JIS の「あ」と本物の `\`。UTF-8 でない名前の `\` も、印にして運ばれる（`fs/name.rs`）
    const mark = (bytes: number[]): string => bytes.map((b) => String.fromCodePoint(0x10fe00 + b)).join('');
    const odd = `${mark([0x82, 0xa0, 0x5c])}..${mark([0x5c])}..${mark([0x5c])}evil.txt`;
    const from = source({ '': [file(odd), file('b\\..\\c:d'), dir('d')], d: [file(`d/${odd}`)] });
    const to = dest();
    to.api.nameForm = 'utf16' as never;
    const items = [{ path: odd, kind: 'file' as const }, { path: 'b\\..\\c:d', kind: 'file' as const }, { path: 'd', kind: 'dir' as const }];
    const r = await crossTransfer({ op: 'copy', items, destDir: 'up', from, to, errorText: String, read });
    expect(r.failed).toEqual([]);
    expect([...to.sent.keys()].sort()).toEqual(['up/b_.._c_d', 'up/d/あ_.._.._evil.txt', 'up/あ_.._.._evil.txt']);
  });

  it('バイトを書ける場所へは、元の名前のまま運ぶ', async () => {
    const to = dest();
    to.api.nameForm = 'bytes' as never;
    await crossTransfer({ op: 'copy', items: [{ path: SJIS, kind: 'dir' }], destDir: 'up', from: source(tree()), to, errorText: String, read });
    expect(to.mkdirs).toEqual([`up/${SJIS}`]);
    expect([...to.sent.keys()].sort()).toEqual([`up/${SJIS}/${SJIS}.txt`, `up/${SJIS}/テスト.txt`].sort());
  });

  it('名前を指定すると、中の項目もその名前で書く（元に戻す）', async () => {
    const from = source({ '': [dir('テスト')], 'テスト': [file('テスト/テスト copy.txt')] });
    const to = dest();
    to.api.nameForm = 'bytes' as never;
    const renamed = new Map([['テスト copy.txt', `${SJIS}.txt`]]);
    await crossTransfer({ op: 'copy', items: [{ path: 'テスト', kind: 'dir', name: SJIS }], destDir: '', from, to, errorText: String, read, renamed });
    expect([...to.sent.keys()]).toEqual([`${SJIS}/${SJIS}.txt`]);
  });

  it('宛先に同じに読める名前があれば運ばない。名前を指定した戻しは、まったく同じ名前だけが邪魔になる', async () => {
    // Shift_JIS の「テスト」
    const sjis = [0x83, 0x65, 0x83, 0x58, 0x83, 0x67].map((b) => String.fromCodePoint(b < 0x80 ? b : 0x10fe00 + b)).join('');
    const from = source({ '': [file('テスト')] });
    const paste = await crossTransfer({ op: 'copy', items: [{ path: 'テスト', kind: 'file' }], destDir: 'up', from, to: dest([file(`up/${sjis}`)]), errorText: String, read });
    expect(paste).toEqual({ done: [], skipped: ['テスト'], failed: [] });
    const back = await crossTransfer({ op: 'copy', items: [{ path: 'テスト', kind: 'file', name: 'テスト' }], destDir: 'up', from, to: dest([file(`up/${sjis}`)]), errorText: String, read });
    expect(back).toEqual({ done: ['テスト'], skipped: [], failed: [] });
  });

  it('ファイルは中身を読んで送る。フォルダは作ってから、隠しファイルも含めて中身を運ぶ', async () => {
    const from = source({ '': [file('a.txt'), dir('d')], d: [file('d/b.txt'), file('d/.env'), dir('d/e')], 'd/e': [file('d/e/c.txt')] });
    const to = dest();
    const r = await crossTransfer({ op: 'copy', items: [{ path: 'a.txt', kind: 'file' }, { path: 'd', kind: 'dir' }], destDir: 'up', from, to, errorText: String, read });
    expect(r).toEqual({ done: ['a.txt', 'd'], skipped: [], failed: [] });
    expect(to.mkdirs).toEqual(['up/d', 'up/d/e']);
    // 同時に運ぶので、終わる順は決まらない
    expect(Object.fromEntries(to.sent)).toEqual({
      'up/a.txt': 'src:a.txt',
      'up/d/b.txt': 'src:d/b.txt',
      'up/d/.env': 'src:d/.env',
      'up/d/e/c.txt': 'src:d/e/c.txt',
    });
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

  it('このデバイスのパスで渡せるときは、中身を読まずに putNative・getNative で運ぶ', async () => {
    const readSpy = vi.fn(read);
    const local = source({ '': [file('a.txt')] });
    local.api.nativePath = vi.fn((p: string) => `/home/u/${p}`);
    const remote = dest();
    remote.api.putNative = vi.fn(async (p: string) => file(p));
    const up = await crossTransfer({ op: 'copy', items: [{ path: 'a.txt', kind: 'file' }], destDir: 'up', from: local, to: remote, errorText: String, read: readSpy });
    expect(up.done).toEqual(['a.txt']);
    expect(remote.api.putNative).toHaveBeenCalledWith('up/a.txt', '/home/u/a.txt');
    expect(remote.api.upload).not.toHaveBeenCalled();

    const net = source({ '': [file('b.txt')] });
    net.api.getNative = vi.fn(async () => {});
    const here = dest();
    here.api.nativePath = vi.fn((p: string) => `/home/u/${p}`);
    const down = await crossTransfer({ op: 'copy', items: [{ path: 'b.txt', kind: 'file' }], destDir: 'dl', from: net, to: here, errorText: String, read: readSpy });
    expect(down.done).toEqual(['b.txt']);
    expect(net.api.getNative).toHaveBeenCalledWith('b.txt', '/home/u/dl/b.txt');
    expect(here.api.upload).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();

    const unknown = source({ '': [file('c.txt')] });
    unknown.api.nativePath = vi.fn(() => null);
    const other = dest();
    other.api.putNative = vi.fn(async (p: string) => file(p));
    await crossTransfer({ op: 'copy', items: [{ path: 'c.txt', kind: 'file' }], destDir: '', from: unknown, to: other, errorText: String, read: readSpy });
    expect(other.api.putNative).not.toHaveBeenCalled();
    expect(other.sent.get('c.txt')).toBe('src:c.txt');
  });

  /** Two places whose files are read by one another's server */
  function servers() {
    const from = source({ '': [file('a.txt'), dir('d')], d: [file('d/b.txt')] });
    const to = dest();
    Object.assign(from.api, { carriesBytes: true });
    Object.assign(to.api, { carriesBytes: true });
    from.api.serverRef = vi.fn((p: string) => ({ path: p }));
    from.api.stat = vi.fn(async (p: string) => (p === 'd' ? dir(p) : { ...file(p), size: 100 }));
    from.api.size = vi.fn(async () => ({ size: 200, files: 2, dirs: 0 }));
    to.api.putFrom = vi.fn(async (p: string, ref: { path: string }, _signal?: AbortSignal, onBytes?: (done: number, total: number) => void) => {
      await (to.api as ExplorerApi).upload(p, new File([`src:${ref.path}`], p)).promise;
      onBytes?.(100, 100);
      return file(p);
    });
    return { from, to };
  }

  it('サーバーの場所どうしは、中身を読まずに putFrom で運び、運んだ大きさと全体を伝える', async () => {
    const { from, to } = servers();
    const readSpy = vi.fn(read);
    const told: [number, number | null][] = [];
    const items = [{ path: 'a.txt', kind: 'file' as const }, { path: 'd', kind: 'dir' as const }];
    const r = await crossTransfer({ op: 'copy', items, destDir: 'to', from, to, errorText: String, read: readSpy, onBytes: (done, total) => told.push([done, total]) });
    expect(r.done).toEqual(['a.txt', 'd']);
    expect(to.api.putFrom).toHaveBeenCalledTimes(2);
    expect(readSpy).not.toHaveBeenCalled();
    expect(told.at(-1)).toEqual([200, 300]);
  });

  it('切り取りは、元のフォルダを数え終えてから消す（開いているフォルダは消せない）', async () => {
    const { from, to } = servers();
    let counted!: () => void;
    from.api.size = vi.fn(() => new Promise<{ size: number; files: number; dirs: number }>((resolve) => (counted = () => resolve({ size: 100, files: 1, dirs: 0 }))));
    const pending = crossTransfer({ op: 'move', items: [{ path: 'd', kind: 'dir' }], destDir: 'to', from, to, errorText: String, read, onBytes: () => {} });
    await vi.waitFor(() => expect(to.api.putFrom).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(from.api.trash).not.toHaveBeenCalled();
    counted();
    await pending;
    expect(from.api.trash).toHaveBeenCalled();
  });

  it('元の大きさを数えている間に元が変わったら、消さない', async () => {
    const { from, to } = servers();
    let counted!: () => void;
    from.api.size = vi.fn(() => new Promise<{ size: number; files: number; dirs: number }>((resolve) => (counted = () => resolve({ size: 100, files: 1, dirs: 0 }))));
    const pending = crossTransfer({ op: 'move', items: [{ path: 'd', kind: 'dir' }], destDir: 'to', from, to, errorText: (e) => (e as Error).message, read, onBytes: () => {} });
    await vi.waitFor(() => expect(to.api.putFrom).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    from.api.listAll = vi.fn(async (p: string) => (p === 'd' ? [{ ...file('d/b.txt'), size: 999_999 }] : []));
    counted();
    const r = await pending;
    expect(from.api.trash).not.toHaveBeenCalled();
    expect(from.api.remove).not.toHaveBeenCalled();
    expect(r.failed.map((f) => f.path)).toEqual(['d']);
  });

  it('元の大きさを数えている間に中止したら、照合のための読み取りをしない', async () => {
    const { from, to } = servers();
    let counted!: () => void;
    from.api.size = vi.fn(() => new Promise<{ size: number; files: number; dirs: number }>((resolve) => (counted = () => resolve({ size: 100, files: 1, dirs: 0 }))));
    const stop = new AbortController();
    const pending = crossTransfer({ op: 'move', items: [{ path: 'd', kind: 'dir' }], destDir: 'to', from, to, errorText: String, read, onBytes: () => {}, signal: stop.signal });
    await vi.waitFor(() => expect(to.api.putFrom).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Only what is read from here on
    const before = from.api.listAll ?? from.api.list;
    const lists = vi.fn((p: string) => before.call(from.api, p));
    from.api.listAll = lists;
    stop.abort();
    counted();
    const r = await pending;
    expect(lists).not.toHaveBeenCalled();
    expect(from.api.trash).not.toHaveBeenCalled();
    expect(r.aborted).toBe(true);
  });

  it('貼り付け先に同じ名前があって書けなかったファイルは、途中のコピーとは案内しない', async () => {
    const from = source({ '': [file('A.txt'), dir('D')], D: [file('D/b.txt')] });
    const to = dest();
    const taken = (): Promise<never> => Promise.reject(Object.assign(new Error('同じ名前があります'), { code: 'exists' }));
    // A place that ignores case: the names are free as they are spelled, and taken all the same
    to.api.stat = vi.fn(async (p: string) => file(p));
    to.api.upload = vi.fn(() => ({ promise: taken(), abort: () => {} }));
    to.api.mkdir = vi.fn(taken);
    const items = [{ path: 'A.txt', kind: 'file' as const }, { path: 'D', kind: 'dir' as const }];
    const r = await crossTransfer({ op: 'copy', items, destDir: 'up', from, to, errorText: (e) => (e as Error).message, read });
    expect(r.failed.map((f) => f.path)).toEqual(['A.txt', 'D']);
    expect(r.leftovers).toBeUndefined();
  });

  it('作ったフォルダの中で同じ名前に当たったら、そのフォルダを途中のコピーとして案内する', async () => {
    const from = source({ '': [dir('d')], d: [file('d/b.txt')] });
    const to = dest();
    to.api.upload = vi.fn(() => ({ promise: Promise.reject(Object.assign(new Error('同じ名前があります'), { code: 'exists' })), abort: () => {} }));
    const r = await crossTransfer({ op: 'copy', items: [{ path: 'd', kind: 'dir' }], destDir: 'up', from, to, errorText: (e) => (e as Error).message, read });
    expect(r.leftovers).toEqual(['up/d']);
  });

  it('同時に運ぶのは concurrency 件まで。結果は渡した項目の順', async () => {
    const names = Array.from({ length: 10 }, (_, i) => `f${i}.txt`);
    const from = source({ '': names.map(file) });
    let active = 0;
    let peak = 0;
    const slow = async (url: string): Promise<Blob> => {
      active++;
      peak = Math.max(peak, active);
      // 後の項目ほど早く終わる
      await new Promise((r) => setTimeout(r, 30 - Number(url.match(/\d+/)![0]) * 2));
      active--;
      return new Blob([url]);
    };
    const to = dest();
    const r = await crossTransfer({ op: 'copy', items: names.map((n) => ({ path: n, kind: 'file' as const })), destDir: '', from, to, errorText: String, read: slow, concurrency: 3 });
    expect(peak).toBe(3);
    expect(r.done).toEqual(names);
    expect(to.sent.size).toBe(10);
  });

  it('フォルダの中で 1 件が失敗しても、他を運び終えてから、そのフォルダを失敗にする', async () => {
    const from = source({ '': [dir('d')], d: [file('d/bad.txt'), file('d/a.txt'), file('d/b.txt')] });
    const to = dest();
    const failing = async (url: string): Promise<Blob> => {
      if (url.includes('bad')) throw new Error('読めませんでした');
      await new Promise((r) => setTimeout(r, 10));
      return new Blob([url]);
    };
    const r = await crossTransfer({ op: 'move', items: [{ path: 'd', kind: 'dir' }], destDir: 'up', from, to, errorText: (e) => (e as Error).message, read: failing });
    expect(r.failed).toEqual([{ path: 'd', message: '読めませんでした' }]);
    expect([...to.sent.keys()].sort()).toEqual(['up/d/a.txt', 'up/d/b.txt']);
    expect(from.api.trash).not.toHaveBeenCalled();
    expect(to.api.remove).not.toHaveBeenCalled();
    expect(r.leftovers).toEqual(['up/d']);
  });

  it('stageFolders: フォルダは一時の名前に運んでから最後の名前にする。失敗したら今までどおり最後の名前に残し、更新のための中断では一時の名前のまま', async () => {
    for (const [fail, closing] of [[false, false], [true, false], [true, true]]) {
      const from = source({ '': [dir('d')], d: [file('d/a.txt')] });
      const to = dest();
      Object.assign(to.api, { stageFolders: true, move: vi.fn(async (_from: string, target: string) => to.api.mkdir(target)) });
      const carry = async (url: string): Promise<Blob> => {
        if (!fail) return new Blob([url]);
        if (closing) explorerTasks.interrupt();
        throw new Error('読めませんでした');
      };
      const r = await crossTransfer({ op: 'copy', items: [{ path: 'd', kind: 'dir' }], destDir: 'up', from, to, errorText: (e) => (e as Error).message, read: carry });
      const staging = to.mkdirs[0];
      expect(staging).toMatch(/^up\/\.fixplor-\w+\.part$/);
      if (closing) {
        expect(to.api.move).not.toHaveBeenCalled();
        expect(r.leftovers).toEqual([staging]);
      } else {
        expect(to.api.move).toHaveBeenCalledWith(staging, 'up/d', false);
        expect(r.leftovers).toEqual(fail ? ['up/d'] : undefined);
      }
      explorerTasks.closing = false;
    }
  });

  it('stageFolders: 最後の名前への付け替えは一時的な失敗ならやり直し、同じ名前ができていれば一時の名前のまま残して元を消さない', async () => {
    for (const [code, failures, tries] of [['denied', 2, 3], ['partial', 1, 1], ['exists', 1, 1]] as const) {
      const from = source({ '': [dir('d')], d: [file('d/a.txt')] });
      const to = dest();
      let left: number = failures;
      const move = vi.fn(async (_from: string, target: string) => {
        if (left-- > 0) throw Object.assign(new Error(code), { code });
        return to.api.mkdir(target);
      });
      Object.assign(to.api, { stageFolders: true, move });
      const r = await crossTransfer({ op: code === 'exists' ? 'move' : 'copy', items: [{ path: 'd', kind: 'dir' }], destDir: 'up', from, to, errorText: (e) => (e as Error).message, read });
      const staging = to.mkdirs[0];
      expect(move, code).toHaveBeenCalledTimes(tries);
      if (code === 'exists') {
        expect(r.failed).toEqual([{ path: 'd', message: 'exists' }]);
        expect(r.leftovers).toEqual([staging]);
        expect(from.api.remove).not.toHaveBeenCalled();
        expect(from.api.trash).not.toHaveBeenCalled();
      } else {
        expect(r.done).toEqual(['d']);
      }
    }
  });

  it('passes signal to getNative when cancelling and skips deleting source or starting queued items', async () => {
    const ctl = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const net = source({ '': [file('a.bin'), file('b.bin')] }, { trash: false });
    net.api.getNative = vi.fn(
      (_path: string, _native: string, signal?: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          seenSignal = signal;
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('中止しました'), { code: 'aborted' })), { once: true });
        }),
    );
    const here = dest();
    here.api.nativePath = vi.fn((p: string) => `/home/u/${p}`);

    const pending = crossTransfer({
      op: 'move',
      items: [{ path: 'a.bin', kind: 'file' }, { path: 'b.bin', kind: 'file' }],
      destDir: 'dl',
      from: net,
      to: here,
      errorText: (e) => (e as Error).message,
      concurrency: 1,
      signal: ctl.signal,
    });
    await vi.waitFor(() => expect(net.api.getNative).toHaveBeenCalledTimes(1));
    ctl.abort();
    const r = await pending;
    expect(seenSignal?.aborted).toBe(true);
    expect(net.api.getNative).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ done: [], skipped: [], failed: [], aborted: true });
    expect(net.api.remove).not.toHaveBeenCalled();
  });

  it('aborts in-flight upload fallback when signal is aborted and does not delete source', async () => {
    const ctl = new AbortController();
    const from = source({ '': [file('a.bin')] }, { trash: false });
    const abortUpload = vi.fn();
    let rejectUpload!: (err: unknown) => void;
    const to = dest();
    to.api.upload = vi.fn(() => ({
      promise: new Promise<Entry>((_res, rej) => {
        rejectUpload = rej;
      }),
      abort: () => {
        abortUpload();
        rejectUpload(Object.assign(new Error('中止しました'), { code: 'aborted' }));
      },
    }));

    const pending = crossTransfer({
      op: 'move',
      items: [{ path: 'a.bin', kind: 'file' }],
      destDir: '',
      from,
      to,
      errorText: (e) => (e as Error).message,
      read,
      signal: ctl.signal,
    });
    await vi.waitFor(() => expect(to.api.upload).toHaveBeenCalledTimes(1));
    ctl.abort();
    const r = await pending;
    expect(abortUpload).toHaveBeenCalledOnce();
    expect(r).toEqual({ done: [], skipped: [], failed: [], aborted: true });
    expect(from.api.remove).not.toHaveBeenCalled();
  });

  it('reports applied items in input order with trashId and excludes skipped, failed, and aborted items', async () => {
    const from = source({
      '': [file('a.txt'), file('skip.txt'), file('bad.txt'), file('alias-src')],
    });
    const to = dest([file('dest/skip.txt')]);
    const failing = async (url: string): Promise<Blob> => {
      if (url.includes('bad')) throw new Error('boom');
      return new Blob([url]);
    };
    let applied: unknown[] = [];
    const r = await crossTransfer({
      op: 'move',
      items: [
        { path: 'a.txt', kind: 'file' },
        { path: 'skip.txt', kind: 'file' },
        { path: 'bad.txt', kind: 'file' },
        { path: 'alias-src', kind: 'file', name: 'renamed.txt' },
      ],
      destDir: 'dest',
      from,
      to,
      errorText: (e) => (e as Error).message,
      read: failing,
      onApplied: (list) => {
        applied = list;
      },
    });
    expect(r.done).toEqual(['a.txt', 'alias-src']);
    expect(r.skipped).toEqual(['skip.txt']);
    expect(r.failed).toEqual([{ path: 'bad.txt', message: 'boom' }]);
    expect(applied).toMatchObject([
      { item: { path: 'a.txt', kind: 'file' }, name: 'a.txt', to: 'dest/a.txt', trashId: 't' },
      { item: { path: 'alias-src', kind: 'file', name: 'renamed.txt' }, name: 'renamed.txt', to: 'dest/renamed.txt', trashId: 't' },
    ]);
  });

  it('uses destination listAll so hidden files with the same name are skipped', async () => {
    const from = source({ '': [file('.env'), file('ok.txt')] });
    const to = dest();
    to.api.list = vi.fn(async () => []);
    to.api.listAll = vi.fn(async () => [file('up/.env')]);
    const r = await crossTransfer({
      op: 'copy',
      items: [{ path: '.env', kind: 'file' }, { path: 'ok.txt', kind: 'file' }],
      destDir: 'up',
      from,
      to,
      errorText: String,
      read,
    });
    expect(r.skipped).toEqual(['.env']);
    expect(r.done).toEqual(['ok.txt']);
    expect([...to.sent.keys()]).toEqual(['up/ok.txt']);
  });
});
