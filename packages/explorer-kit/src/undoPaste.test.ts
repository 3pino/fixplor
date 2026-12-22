// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { crossTransfer, verifyDigests, verifyPair, type CrossApplied, type CrossResult } from './crossPlace';
import { copyEntry, createEntry, crossCopyEntry, crossMoveEntry, ExplorerHistory, groupEntry, HistoryBlockedError, HistoryBusyError, HistoryDeclinedError, moveEntry, type HistoryEnv } from './history';
import { readTree } from './placeOps';
import type { ConfirmOptions } from './types';
import { memoryPlace, readMemory, type MemoryPlace } from './test-support/memoryPlace';

// Undo and cancel must never lose data. The table of cases: places with and without a trash × copy and cut ×
// one file, a folder, several items × finished, cancelled, partly failed × undo and redo.

const errorText = (e: unknown): string => (e as Error).message;

function screen(answer: boolean | (() => boolean | Promise<boolean>) = true) {
  const asked: ConfirmOptions[] = [];
  const notes: string[] = [];
  const env: HistoryEnv = {
    confirm: async (c) => {
      asked.push(c);
      return typeof answer === 'function' ? answer() : answer;
    },
    note: (t) => void notes.push(t),
  };
  return { asked, notes, env };
}

async function paste(op: 'copy' | 'move', from: MemoryPlace, to: MemoryPlace, paths: string[], signal?: AbortSignal): Promise<{ result: CrossResult; applied: CrossApplied[] }> {
  let applied: CrossApplied[] = [];
  const result = await crossTransfer({
    op,
    items: paths.map((path) => ({ path, kind: from.nodes.get(path)!.kind })),
    destDir: 'in',
    from: from.source,
    to: to.source,
    errorText,
    read: readMemory,
    onApplied: (l) => (applied = l),
    signal,
  });
  return { result, applied };
}

const entryFor = (op: 'copy' | 'move', from: MemoryPlace, to: MemoryPlace, applied: CrossApplied[]) =>
  (op === 'move' ? crossMoveEntry : crossCopyEntry)({ from: from.source, to: to.source, errorText, read: readMemory, where: (d) => `share/${d}` }, applied);

const SHAPES: [string, Record<string, string>, string[]][] = [
  ['a file', { 'a.txt': 'aaa' }, ['a.txt']],
  ['a folder', { 'd/x.txt': 'x', 'd/sub/y.txt': 'yy', 'd/empty/': '' }, ['d']],
  ['several items', { 'a.txt': 'aaa', 'b.txt': 'b', 'd/x.txt': 'x' }, ['a.txt', 'b.txt', 'd']],
];

for (const [fromTrash, toTrash] of [[true, true], [true, false], [false, true], [false, false]]) {
  for (const stat of [false, true]) {
    describe(`from a place ${fromTrash ? 'with' : 'without'} a trash to one ${toTrash ? 'with' : 'without'}${stat ? ' (reading single items)' : ''}`, () => {
      for (const [shape, tree, paths] of SHAPES) {
        for (const op of ['copy', 'move'] as const) {
          it(`${op} of ${shape}: undo and redo go back and forth without losing anything`, async () => {
            const from = memoryPlace(tree, { trash: fromTrash, stat });
            const to = memoryPlace({ 'in/': '', 'in/other.txt': 'other' }, { trash: toTrash, stat });
            const [from0, to0] = [from.dump(), to.dump()];
            const { result, applied } = await paste(op, from, to, paths);
            expect(result.done).toEqual(paths);
            const [from1, to1] = [from.dump(), to.dump()];
            const e = entryFor(op, from, to, applied);
            const { env, asked, notes } = screen();
            for (let round = 0; round < 2; round++) {
              await e.undo(undefined, env);
              expect([from.dump(), to.dump()]).toEqual([from0, to0]);
              await e.redo(undefined, env);
              expect([from.dump(), to.dump()]).toEqual([from1, to1]);
            }
            expect(notes).toEqual([]);
            // Only taking a copy out of a place without a trash destroys something, so only that asks.
            expect(asked).toHaveLength(op === 'copy' && !toTrash ? 2 : 0);
          });
        }
      }
    });
  }
}

describe('undoing a copy in a place without a trash', () => {
  const setup = async (tree: Record<string, string>, paths: string[], opts: { mtime?: boolean } = {}) => {
    const from = memoryPlace(tree);
    const to = memoryPlace({ 'in/': '' }, { trash: false, ...opts });
    const { applied } = await paste('copy', from, to, paths);
    return { from, to, e: entryFor('copy', from, to, applied) };
  };

  it('says what is deleted, from where, and that it cannot be undone', async () => {
    const { e } = await setup({ 'a.txt': 'a' }, ['a.txt']);
    const { env, asked } = screen();
    await e.undo(undefined, env);
    expect(asked).toEqual([{ title: '「a.txt」を完全に削除しますか', body: '貼り付けを元に戻すため、「share/in」から完全に削除します。元に戻せません', okLabel: '完全に削除', danger: true }]);
  });

  it('does nothing when declined, and keeps the entry', async () => {
    const { from, to, e } = await setup({ 'a.txt': 'a', 'b.txt': 'b' }, ['a.txt', 'b.txt']);
    const h = new ExplorerHistory();
    let olderUndone = false;
    h.push({ label: 'older', undo: async () => void (olderUndone = true), redo: async () => {} });
    h.push(e);
    const before = [from.dump(), to.dump()];
    await expect(h.undo(undefined, screen(false).env)).rejects.toBeInstanceOf(HistoryDeclinedError);
    expect([from.dump(), to.dump()]).toEqual(before);
    expect(h.undoLabel).toBe('ペースト: 2 件');
    expect(olderUndone).toBe(false);
    expect(h.canRedo).toBe(false);
  });

  it('refuses to delete without a way to ask', async () => {
    const { to, e } = await setup({ 'a.txt': 'a' }, ['a.txt']);
    await expect(e.undo()).rejects.toThrow('確認を出せない');
    expect(to.dump()).toHaveProperty(['in/a.txt']);
  });

  it('keeps a file edited after the paste, even at the same size, and deletes the others', async () => {
    const { to, e } = await setup({ 'a.txt': 'aaa', 'b.txt': 'b' }, ['a.txt', 'b.txt']);
    to.put('in/a.txt', 'zzz');
    const { env, asked, notes } = screen();
    await e.undo(undefined, env);
    expect(asked[0].title).toBe('「b.txt」を完全に削除しますか');
    expect(asked[0].body).toContain('「a.txt」は、削除せずに残します');
    expect(notes.join()).toContain('「a.txt」は、貼り付けたあとに変わっているため、削除しませんでした');
    expect(to.dump()).toEqual({ 'in/': '', 'in/a.txt': 'zzz' });
    // Redo only brings back what undo removed.
    await e.redo(undefined, env);
    expect(to.dump()).toEqual({ 'in/': '', 'in/a.txt': 'zzz', 'in/b.txt': 'b' });
  });

  it('keeps a folder somebody added to, without asking, and leaves the history', async () => {
    const { to, e } = await setup({ 'd/x.txt': 'x' }, ['d']);
    to.put('in/d/new.txt', 'mine');
    const h = new ExplorerHistory();
    h.push(e);
    const { env, asked } = screen();
    await expect(h.undo(undefined, env)).rejects.toBeInstanceOf(HistoryBlockedError);
    expect(asked).toEqual([]);
    expect(to.dump()).toHaveProperty(['in/d/new.txt']);
    expect(to.dump()).toHaveProperty(['in/d/x.txt']);
    expect(h.canUndo).toBe(false);
  });

  it('checks once more after the answer: an item changed while the dialog was open stays', async () => {
    const { to, e } = await setup({ 'a.txt': 'a' }, ['a.txt']);
    const { env } = screen(() => {
      to.put('in/a.txt', 'edited');
      return true;
    });
    await expect(e.undo(undefined, env)).rejects.toBeInstanceOf(HistoryBlockedError);
    expect(to.dump()).toHaveProperty(['in/a.txt'], 'edited');
  });

  it('warns when the place does not tell modification times and content cannot be verified', async () => {
    const from = memoryPlace({ 'a.txt': 'a' });
    const to = memoryPlace({ 'in/': '' }, { trash: false, mtime: false });
    const { applied } = await paste('copy', from, to, ['a.txt']);
    const e = crossCopyEntry({ from: from.source, to: to.source, errorText, read: async () => { throw new Error('offline'); }, where: (d) => `share/${d}` }, applied);
    const { env, asked } = screen();
    await e.undo(undefined, env);
    expect(asked[0].body).toContain('変わったかを確認できません');
  });

  it('verifies large files by Range chunks instead of a whole GET that would hit 413', async () => {
    const size = 65 * 1024 * 1024;
    const chunk = 4 * 1024 * 1024;
    const makeChunk = (start: number, end: number): Uint8Array<ArrayBuffer> => new Uint8Array(end - start).fill((start / chunk) % 251);
    const expected: Uint8Array[] = [];
    for (let pos = 0; pos < size; pos += chunk) {
      expected.push(new Uint8Array(await crypto.subtle.digest('SHA-256', makeChunk(pos, Math.min(size, pos + chunk)))));
    }
    const ranges: string[] = [];
    let corrupt = false;
    let badTotal = false;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const range = new Headers(init?.headers).get('Range');
      if (!range) return new Response('too large', { status: 413 });
      ranges.push(range);
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      const start = Number(m[1]);
      const end = Number(m[2]) + 1;
      const body = makeChunk(start, end);
      if (corrupt && start === 0) body[0] ^= 1;
      const total = badTotal ? size + 1 : size;
      return new Response(body, { status: 206, headers: { 'Content-Range': `bytes ${start}-${end - 1}/${total}` } });
    });
    try {
      expect(await verifyDigests('fixdav://localhost/big', size, expected)).toBe(true);
      expect(ranges[0]).toBe(`bytes=0-${chunk - 1}`);
      expect(ranges.length).toBe(expected.length);
      corrupt = true;
      expect(await verifyDigests('fixdav://localhost/big', size, expected)).toBe(false);
      corrupt = false;
      badTotal = true;
      await expect(verifyDigests('fixdav://localhost/big', size, expected)).rejects.toThrow('長さが合わない');
      badTotal = false;
      const a = memoryPlace({ 'big.bin': '' }, { trash: false });
      const b = memoryPlace({ 'in/big.bin': '' }, { trash: false });
      const snap = new Map([['', { kind: 'file' as const, size, modified: 1000 }]]);
      await verifyPair(a.source, 'big.bin', b.source, 'in/big.bin', snap, undefined, new Map([['', expected]]));
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('treats an item that is already gone as undone', async () => {
    const { to, e } = await setup({ 'a.txt': 'a' }, ['a.txt']);
    to.nodes.delete('in/a.txt');
    const { env, asked } = screen();
    await e.undo(undefined, env);
    expect(asked).toEqual([]);
  });

  it('keeps the entry when the connection is lost, and finishes on a retry', async () => {
    const { from, to, e } = await setup({ 'a.txt': 'a', 'b.txt': 'b' }, ['a.txt', 'b.txt']);
    const h = new ExplorerHistory();
    h.push(e);
    to.before = (op, path) => {
      if (op === 'remove' && path === 'in/a.txt') throw new Error('offline');
    };
    await expect(h.undo(undefined, screen().env)).rejects.toThrow('「a.txt」を削除できませんでした: offline');
    expect(to.dump()).toEqual({ 'in/': '', 'in/a.txt': 'a' });
    expect(h.canUndo).toBe(true);
    to.before = () => {};
    const { env, asked } = screen();
    await h.undo(undefined, env);
    expect(asked[0].title).toBe('「a.txt」を完全に削除しますか');
    expect(to.dump()).toEqual({ 'in/': '' });
    expect(from.dump()).toEqual({ 'a.txt': 'a', 'b.txt': 'b' });
  });

  it('never switches from a refused trash request to permanent deletion', async () => {
    const from = memoryPlace({ 'a.txt': 'a' });
    const to = memoryPlace({ 'in/': '' });
    const { applied } = await paste('copy', from, to, ['a.txt']);
    to.before = (op) => {
      if (op === 'trash') throw Object.assign(new Error('no trash'), { code: 'no_trash' });
    };
    const e = entryFor('copy', from, to, applied);
    const { env, asked } = screen();
    await expect(e.undo(undefined, env)).rejects.toThrow('no trash');
    expect(asked).toHaveLength(0);
    expect(to.dump()).toHaveProperty(['in/a.txt']);
  });

  it('redo stops with the name when the source is gone or the name is taken', async () => {
    const { from, to, e } = await setup({ 'a.txt': 'a' }, ['a.txt']);
    const { env } = screen();
    await e.undo(undefined, env);
    to.put('in/a.txt', 'other');
    await expect(e.redo(undefined, env)).rejects.toThrow('「a.txt」は同じ名前があるため、やり直せません');
    expect(to.dump()).toHaveProperty(['in/a.txt'], 'other');
    to.nodes.delete('in/a.txt');
    from.nodes.delete('a.txt');
    await expect(e.redo(undefined, env)).rejects.toThrow('「a.txt」が元の場所に見つからないため、やり直せません');
    expect(to.dump()).toEqual({ 'in/': '' });
  });

  it('works the same for a copy inside one place and for a new item', async () => {
    const p = memoryPlace({ 'a.txt': 'a', 'in/': '' }, { trash: false });
    await p.api.copy('a.txt', 'in/a.txt');
    const e = copyEntry(p.api, [{ from: 'a.txt', to: 'in/a.txt', snapshot: (await readTree(p.api, 'in/a.txt'))! }], undefined, { trash: false });
    const { env, asked } = screen();
    await e.undo(undefined, env);
    expect(p.dump()).toEqual({ 'a.txt': 'a', 'in/': '' });
    await e.redo(undefined, env);
    p.put('in/a.txt', 'b');
    await expect(e.undo(undefined, env)).rejects.toBeInstanceOf(HistoryBlockedError);
    expect(asked).toHaveLength(1);

    p.put('new.txt', '');
    const made = createEntry(p.api, 'new.txt', 'file', undefined, { trash: false, snapshot: (await readTree(p.api, 'new.txt'))! });
    p.put('new.txt', 'written');
    await expect(made.undo(undefined, env)).rejects.toBeInstanceOf(HistoryBlockedError);
    expect(p.dump()).toHaveProperty(['new.txt'], 'written');
  });
});

describe('undoing a cut', () => {
  it('carries edits made after the paste back instead of restoring the old version from the trash', async () => {
    const from = memoryPlace({ 'a.txt': 'old' }, { trash: true });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    const { applied } = await paste('move', from, to, ['a.txt']);
    expect(applied[0].trashId).toBeTruthy();
    to.put('in/a.txt', 'new');
    await entryFor('move', from, to, applied).undo(undefined, screen().env);
    expect(from.dump()).toEqual({ 'a.txt': 'new' });
    expect(to.dump()).toEqual({ 'in/': '' });
  });

  it('carries items added to a pasted folder back too', async () => {
    const from = memoryPlace({ 'd/x.txt': 'x' }, { trash: true });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    const { applied } = await paste('move', from, to, ['d']);
    to.put('in/d/new.txt', 'n');
    await entryFor('move', from, to, applied).undo(undefined, screen().env);
    expect(from.dump()).toEqual({ 'd/': '', 'd/new.txt': 'n', 'd/x.txt': 'x' });
    expect(to.dump()).toEqual({ 'in/': '' });
  });

  it('does not remove the pasted side when what was written back is not complete', async () => {
    const from = memoryPlace({ 'd/x.txt': 'x', 'd/y.txt': 'y' }, { trash: false });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    const { applied } = await paste('move', from, to, ['d']);
    const e = entryFor('move', from, to, applied);
    // The write is reported as finished, but a file is missing afterwards.
    from.before = (op, path) => {
      if (op === 'list' && path === 'd') from.nodes.delete('d/y.txt');
    };
    await expect(e.undo(undefined, screen().env)).rejects.toThrow('合わない');
    expect(to.dump()).toEqual({ 'in/': '', 'in/d/': '', 'in/d/x.txt': 'x', 'in/d/y.txt': 'y' });
    expect(from.dump()).toEqual({ 'd/': '', 'd/x.txt': 'x' });
    from.before = () => {};
    await from.api.remove!('d'); // user checks and clears the incomplete folder first
    await e.undo(undefined, screen().env);
    expect(from.dump()).toEqual({ 'd/': '', 'd/x.txt': 'x', 'd/y.txt': 'y' });
    expect(to.dump()).toEqual({ 'in/': '' });
  });

  it('keeps the pasted side whole when the connection drops while writing back', async () => {
    const from = memoryPlace({ 'd/x.txt': 'x', 'd/y.txt': 'y' }, { trash: false });
    const to = memoryPlace({ 'in/': '' }, { trash: true });
    const { applied } = await paste('move', from, to, ['d']);
    const pasted = to.dump();
    let down = false;
    from.before = (op, path) => {
      if (op === 'upload' && path === 'd/y.txt') down = true;
      if (down) throw new Error('offline');
    };
    const e = entryFor('move', from, to, applied);
    await expect(e.undo(undefined, screen().env)).rejects.toThrow('途中までのコピー「d」');
    expect(to.dump()).toEqual(pasted);
  });

  for (const fromTrash of [true, false]) {
    it(`when only removing the pasted side fails, a retry removes it (${fromTrash ? 'restored from the trash' : 'written back'})`, async () => {
      const from = memoryPlace({ 'a.txt': 'a' }, { trash: fromTrash });
      const to = memoryPlace({ 'in/': '' }, { trash: false });
      const { applied } = await paste('move', from, to, ['a.txt']);
      const h = new ExplorerHistory();
      h.push(entryFor('move', from, to, applied));
      to.before = (op) => {
        if (op === 'remove') throw new Error('busy');
      };
      await expect(h.undo(undefined, screen().env)).rejects.toThrow('「a.txt」は元の場所へ戻しましたが、移動先を取り除けませんでした');
      expect(from.dump()).toEqual({ 'a.txt': 'a' });
      expect(to.dump()).toHaveProperty(['in/a.txt']);
      to.before = () => {};
      await h.undo(undefined, screen().env);
      expect(from.dump()).toEqual({ 'a.txt': 'a' });
      expect(to.dump()).toEqual({ 'in/': '' });
      await h.redo(undefined, screen().env);
      expect(from.dump()).toEqual({});
      expect(to.dump()).toEqual({ 'in/': '', 'in/a.txt': 'a' });
    });
  }

  for (const damage of ['missing', 'same-size', 'wrong-trash']) {
    it(`retains the pasted copy when the surviving side is ${damage}`, async () => {
      const from = memoryPlace({ 'a': 'x' }, { trash: damage === 'wrong-trash' });
      const to = memoryPlace({ 'in/': '' }, { trash: false });
      const { applied } = await paste('move', from, to, ['a']);
      const e = entryFor('move', from, to, applied);
      if (damage === 'wrong-trash') {
        const node = from.bin.get(applied[0].trashId!)![0][1];
        if (node.kind === 'file') node.body = 'z';
      } else {
        to.before = (op) => { if (op === 'remove') throw new Error('busy'); };
        await expect(e.undo(undefined, screen().env)).rejects.toThrow('busy');
        to.before = () => {};
        const node = from.nodes.get('a')!;
        if (damage === 'missing') from.nodes.delete('a');
        else if (node.kind === 'file') node.body = 'z';
      }
      await expect(e.undo(undefined, screen().env)).rejects.toThrow();
      expect(to.dump()['in/a']).toBe('x');
    });
  }

  it('a retry does not remove the pasted side when it was edited in between', async () => {
    const from = memoryPlace({ 'a.txt': 'a' }, { trash: true });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    const { applied } = await paste('move', from, to, ['a.txt']);
    const e = entryFor('move', from, to, applied);
    to.before = (op) => {
      if (op === 'remove') throw new Error('busy');
    };
    await expect(e.undo(undefined, screen().env)).rejects.toThrow('busy');
    to.before = () => {};
    to.put('in/a.txt', 'edited');
    const { env, notes } = screen();
    await e.undo(undefined, env);
    expect(to.dump()).toHaveProperty(['in/a.txt'], 'edited');
    expect(notes.join()).toContain('変わっているため');
  });

  it('inside one place, a partly failed undo is finished by a retry', async () => {
    const p = memoryPlace({ 'a.txt': 'a', 'b.txt': 'b', 'in/': '' }, { trash: false });
    await p.api.move('a.txt', 'in/a.txt');
    await p.api.move('b.txt', 'in/b.txt');
    const h = new ExplorerHistory();
    h.push(moveEntry(p.api, [{ from: 'a.txt', to: 'in/a.txt' }, { from: 'b.txt', to: 'in/b.txt' }]));
    p.put('a.txt', 'taken');
    await expect(h.undo()).rejects.toThrow('「a.txt」は元の場所に同じ名前があるため、戻せません');
    expect(p.dump()).toEqual({ 'a.txt': 'taken', 'b.txt': 'b', 'in/': '', 'in/a.txt': 'a' });
    p.nodes.delete('a.txt');
    await h.undo();
    expect(p.dump()).toEqual({ 'a.txt': 'a', 'b.txt': 'b', 'in/': '' });
  });
});

describe('cancelling and failing halfway', () => {
  for (const op of ['copy', 'move'] as const) {
    for (const remove of [true, false]) {
      it(`${op}: finished items stay and can be undone, the unfinished folder is reported${remove ? '' : ' (a place that only deletes through its trash)'}`, async () => {
        const from = memoryPlace({ 'a.txt': 'a', 'd/x.txt': 'x', 'd/y.txt': 'y', 'd/sub/z.txt': 'z' }, { trash: false });
        const to = memoryPlace({ 'in/': '' }, { trash: !remove, remove });
        const from0 = from.dump();
        const ctl = new AbortController();
        to.before = async (what, path) => {
          if (what !== 'upload' || !path.startsWith('in/d/')) return;
          // Cancel once the single file is completely done and part of the folder has arrived.
          if (path === 'in/d/y.txt') {
            while (!to.nodes.has('in/d/x.txt') || !to.nodes.has('in/a.txt') || (op === 'move' && from.nodes.has('a.txt'))) await new Promise((r) => setTimeout(r, 1));
            ctl.abort();
          }
        };
        const { result, applied } = await paste(op, from, to, ['a.txt', 'd'], ctl.signal);
        expect(result).toMatchObject({ done: ['a.txt'], failed: [], aborted: true });
        expect(result.leftovers).toEqual(['in/d']);
        expect(to.dump()).toMatchObject({ 'in/d/x.txt': 'x', 'in/a.txt': 'a' });
        expect(from.dump()).toEqual(op === 'copy' ? from0 : Object.fromEntries(Object.entries(from0).filter(([p]) => p !== 'a.txt')));
        await entryFor(op, from, to, applied).undo(undefined, screen().env);
        expect(from.dump()).toEqual(from0);
        expect(to.dump()['in/a.txt']).toBeUndefined();
        expect(to.dump()['in/d/x.txt']).toBe('x');
      });
    }
  }

  it('reports a file that finished although it was cancelled', async () => {
    const from = memoryPlace({ 'a.txt': 'a' }, { trash: false });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    const ctl = new AbortController();
    const upload = to.api.upload.bind(to.api);
    to.api.upload = (path, file) => ({
      promise: upload(path, file).promise.then((e) => {
        ctl.abort();
        return e;
      }),
      abort: () => {},
    });
    const { result } = await paste('move', from, to, ['a.txt'], ctl.signal);
    expect(result.aborted).toBe(true);
    expect(from.dump()).toEqual({ 'a.txt': 'a' });
    expect(to.dump()['in/a.txt']).toBe('a');
    expect(result.leftovers).toEqual(['in/a.txt']);
  });

  it('never cleans a name on a read failure before upload', async () => {
    const from = memoryPlace({ a: 'x' });
    const to = memoryPlace({ 'in/': '' });
    from.before = (op) => {
      if (op === 'read') {
        to.put('in/a', 'theirs');
        throw new Error('offline');
      }
    };
    await paste('copy', from, to, ['a']);
    expect(to.log).toEqual([]);
    expect(to.dump()['in/a']).toBe('theirs');
  });

  it('moves verified items both ways on a drive without a bin and keeps only the unsupported stream item', async () => {
    const from = memoryPlace({ plain: 'a', zone: 'b', extra: 'c' }, { trash: true });
    from.api.trashable = () => false;
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    from.api.moveStreams = async (path) => {
      if (path === 'extra') throw new Error('extra stream');
      return path === 'zone' ? [42] : null;
    };
    const zones: string[] = [];
    to.api.putZone = async (path, data) => { if (data[0] === 42) zones.push(path); };
    const { applied, result } = await paste('move', from, to, ['plain', 'zone', 'extra']);
    expect(result.done).toEqual(['plain', 'zone']);
    expect(result.failed[0].message).toContain('extra stream');
    expect(zones).toEqual(['in/zone']);
    expect(from.dump()).toEqual({ extra: 'c' });
    const entry = entryFor('move', from, to, applied);
    await entry.undo(undefined, screen().env);
    expect(from.dump()).toEqual({ plain: 'a', zone: 'b', extra: 'c' });
    await entry.redo(undefined, screen().env);
    expect(from.dump()).toEqual({ extra: 'c' });
  });

  it('keeps the source on no_trash during a cut', async () => {
    const from = memoryPlace({ a: 'x' });
    const to = memoryPlace({ 'in/': '' });
    from.before = (op) => { if (op === 'trash') throw Object.assign(new Error('no bin'), { code: 'no_trash' }); };
    await paste('move', from, to, ['a']);
    expect(from.dump().a).toBe('x');
    expect(to.dump()['in/a']).toBe('x');
  });

  it('checks snapshots even if trash availability changes', async () => {
    const from = memoryPlace({ 'd/a': 'x' });
    const to = memoryPlace({ 'in/': '' });
    const { applied } = await paste('copy', from, to, ['d']);
    expect(applied[0].snapshot).toBeDefined();
    to.api.trashable = () => false;
    to.put('in/d/new', 'keep');
    await expect(entryFor('copy', from, to, applied).undo(undefined, screen().env)).rejects.toThrow();
    await expect(copyEntry(to.api, [{ from: 'd', to: 'in/d' }]).undo(undefined, screen().env)).rejects.toThrow();
    expect(to.dump()['in/d/new']).toBe('keep');
  });

  it('a file somebody else put into the folder stays', async () => {
    const from = memoryPlace({ 'd/x.txt': 'x', 'd/bad.txt': 'b' });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    from.before = (op, path) => {
      if (op === 'read' && path === 'd/bad.txt') {
        to.put('in/d/theirs.txt', 'keep');
        throw new Error('unreadable');
      }
    };
    const { result } = await paste('copy', from, to, ['d']);
    expect(result.failed).toEqual([{ path: 'd', message: 'unreadable' }]);
    expect(result.leftovers).toEqual(['in/d']);
    expect(to.dump()).toEqual({ 'in/': '', 'in/d/': '', 'in/d/theirs.txt': 'keep', 'in/d/x.txt': 'x' });
  });

  it('never touches an item that took the name meanwhile', async () => {
    const from = memoryPlace({ 'a.txt': 'a' }, { trash: false });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    to.before = (op) => {
      if (op === 'upload') to.put('in/a.txt', 'theirs');
    };
    const { result } = await paste('move', from, to, ['a.txt']);
    expect(result.failed).toHaveLength(1);
    expect(to.dump()).toEqual({ 'in/': '', 'in/a.txt': 'theirs' });
    expect(from.dump()).toEqual({ 'a.txt': 'a' });
  });

  it('tells about a leftover it could not clean up', async () => {
    const from = memoryPlace({ 'd/x.txt': 'x' });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    let down = false;
    to.before = (op) => {
      if (op === 'upload') down = true;
      if (down) throw new Error('offline');
    };
    const { result } = await paste('copy', from, to, ['d']);
    expect(result.leftovers).toEqual(['in/d']);
  });

  it('a cut does not remove a source that changed while it was copied', async () => {
    const from = memoryPlace({ 'd/x.txt': 'x' }, { trash: false });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    to.before = (op) => {
      if (op === 'upload') from.put('d/late.txt', 'late');
    };
    const { result } = await paste('move', from, to, ['d']);
    expect(result.failed[0].message).toContain('元が変わった');
    expect(from.dump()).toEqual({ 'd/': '', 'd/late.txt': 'late', 'd/x.txt': 'x' });
    expect(to.dump()['in/d/x.txt']).toBe('x');
  });

  it.each(['move', 'copy'] as const)('keeps and names a late child during %s removal', async (op) => {
    const from = memoryPlace({ 'd/deep/a': 'a', 'd/b': 'b' }, { trash: false });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    const old = op === 'move' ? from : to;
    const late = op === 'move' ? 'd/deep/new.txt' : 'in/d/deep/new.txt';
    old.before = (action) => { if (action === 'remove') old.put(late, 'keep'); };
    const { result, applied } = await paste(op, from, to, ['d']);
    if (op === 'move') expect(result.failed[0].message).toContain('new.txt');
    else await expect(entryFor('copy', from, to, applied).undo(undefined, screen().env)).rejects.toThrow('new.txt');
    expect(old.dump()[late]).toBe('keep');
  });

  it('moves without timestamps and detects same-minute edits on cut and copy undo', async () => {
    const from = memoryPlace({ a: 'a', b: 'b' }, { mtime: false, trash: false });
    const to = memoryPlace({ 'in/': '' }, { mtime: false, trash: false });
    const moved = await paste('move', from, to, ['a']);
    expect(from.dump()).toEqual({ b: 'b' });
    await entryFor('move', from, to, moved.applied).undo(undefined, screen().env);
    expect(from.dump().a).toBe('a');
    const copy = await paste('copy', from, to, ['b']);
    to.put('in/b', 'z');
    await expect(entryFor('copy', from, to, copy.applied).undo(undefined, screen().env)).rejects.toThrow();
    expect(to.dump()['in/b']).toBe('z');
    const coarse = memoryPlace({ c: 'c' }, { trash: false });
    coarse.nodes.get('c')!.modified = 60000;
    to.before = (action) => { if (action === 'upload') { coarse.put('c', 'x'); coarse.nodes.get('c')!.modified = 60000; } };
    await paste('move', coarse, to, ['c']);
    expect(coarse.dump().c).toBe('x');
  });

  it('a cut whose source cannot be removed is reported but not applied', async () => {
    const from = memoryPlace({ 'a.txt': 'a' }, { trash: false });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    from.before = (op) => {
      if (op === 'remove') throw new Error('denied');
    };
    const { result } = await paste('move', from, to, ['a.txt']);
    expect(result.done).toEqual([]);
    expect(result.failed[0].message).toContain('元にも残っています');
    expect(result.copied).toMatchObject([{ to: 'in/a.txt', sourceIntact: true }]);
    expect(from.dump()).toEqual({ 'a.txt': 'a' });
    expect(to.dump()['in/a.txt']).toBe('a');
  });

  it('tells when the source is only partly removed', async () => {
    const from = memoryPlace({ 'd/x.txt': 'x', 'd/y.txt': 'y' }, { trash: false });
    const to = memoryPlace({ 'in/': '' }, { trash: false });
    from.before = (op) => {
      if (op !== 'remove') return;
      from.nodes.delete('d/x.txt');
      throw new Error('denied');
    };
    const { result } = await paste('move', from, to, ['d']);
    expect(result.copied).toMatchObject([{ to: 'in/d', sourceIntact: false }]);
    expect(to.dump()).toEqual({ 'in/': '', 'in/d/': '', 'in/d/x.txt': 'x', 'in/d/y.txt': 'y' });
  });
});

describe('what cannot be undone', () => {
  const simple = (label: string, log: string[]) => ({ label, undo: async () => void log.push(`undo ${label}`), redo: async () => void log.push(`redo ${label}`) });

  it('a barrier is reported once, names what comes next, and only then lets the older operation be undone', async () => {
    const h = new ExplorerHistory();
    const log: string[] = [];
    h.push(simple('older', log));
    h.pushBarrier('完全に削除: a.txt', '戻せません');
    h.pushBarrier('完全に削除: b.txt', '戻せません');
    await expect(h.undo()).rejects.toThrow('「完全に削除: b.txt」は元に戻せません: 戻せません。もう一度元に戻すと、その前の「older」を元に戻します');
    expect(log).toEqual([]);
    expect(h.canRedo).toBe(false);
    expect(await h.undo()).toBe('older');
  });

  it('nothing is undone while an operation is still running', async () => {
    const h = new ExplorerHistory();
    const log: string[] = [];
    h.push(simple('older', log));
    const release = h.hold();
    await expect(h.undo()).rejects.toBeInstanceOf(HistoryBusyError);
    release();
    release();
    expect(await h.undo()).toBe('older');
  });

  it('an operation recorded while an undo runs is not lost', async () => {
    const h = new ExplorerHistory();
    const log: string[] = [];
    let finish!: () => void;
    h.push({ label: 'slow', undo: () => new Promise<void>((r) => (finish = r)), redo: async () => {} });
    const running = h.undo();
    h.push(simple('newer', log));
    finish();
    await running;
    expect(h.undoLabel).toBe('newer');
    expect(await h.undo()).toBe('newer');
    expect(await h.undo()).toBeNull();
  });

  it('one paste with several kinds of results is undone in one step, and tells what stays', async () => {
    const h = new ExplorerHistory();
    const log: string[] = [];
    h.push(groupEntry('paste', [simple('one', log), simple('two', log)], '上書きしたものは戻せません'));
    const { env, notes } = screen();
    await h.undo(undefined, env);
    expect(log).toEqual(['undo two', 'undo one']);
    expect(notes).toEqual(['上書きしたものは戻せません']);
    await h.redo(undefined, env);
    expect(log.slice(2)).toEqual(['redo one', 'redo two']);
  });
});
