import { describe, expect, it, vi } from 'vitest';
import { RULES, checkTransfer, planTransfer, runTransfer, transferFailure, type TransferItem } from './test-support/rules';
import * as kit from './index';
import type { ByteProgress, Entry } from './types';

const f = (path: string): TransferItem => ({ path, kind: 'file' });
const d = (path: string): TransferItem => ({ path, kind: 'dir' });
const entry = (path: string, kind: 'file' | 'dir' = 'file'): Entry => ({
  name: path.split('/').pop()!,
  path,
  kind,
  size: 1,
  modified: 0,
  mime: null,
});
const entries = (...list: Entry[]) => new Map(list.map((e) => [e.name, e]));

describe('UTF-8 でない名前との重複', () => {
  // Shift_JIS の「テスト」
  const sjis = [0x83, 0x65, 0x83, 0x58, 0x83, 0x67].map((b) => String.fromCodePoint(b < 0x80 ? b : 0x10fe00 + b)).join('');

  it('同じに読める項目は上書きの対象で、書く先はその項目の名前', () => {
    expect(planTransfer('copy', [f('x/テスト')], 'y', entries(entry(`y/${sjis}`)))[0]).toMatchObject({ kind: 'overwrite', to: `y/${sjis}` });
  });

  it('ゴミ箱から元へ戻すときは、まったく同じ名前だけが邪魔になる', () => {
    const item: TransferItem = { path: '.trash/1', kind: 'file', name: sjis, trash: { where: 'item', restoreTo: `y/${sjis}` } };
    expect(planTransfer('move', [item], 'y', entries(entry('y/テスト')))[0]).toMatchObject({ kind: 'create', to: `y/${sjis}` });
  });
});

describe('checkTransfer（置き場所の決まりと同じ）', () => {
  it('いちばん上の側の移動・コピーはできる（フォルダの移動も）', () => {
    expect(checkTransfer('move', d('docs'), 'other').ok).toBe(true);
    expect(checkTransfer('move', f('a.txt'), 'docs').ok).toBe(true);
    expect(checkTransfer('copy', f('a.txt'), 'docs').ok).toBe(true);
  });
  it('特別なフォルダの内外の間は移動できない（コピーは可）', () => {
    expect(checkTransfer('move', f('a.txt'), 'special')).toMatchObject({ ok: false });
    expect(checkTransfer('move', f('special/x.png'), 'docs')).toMatchObject({ ok: false });
    expect(checkTransfer('copy', f('a.txt'), 'special').ok).toBe(true);
    expect(checkTransfer('copy', f('special/x.png'), 'docs').ok).toBe(true);
  });
  it('フォルダをコピーできる（他の場所へ）', () => {
    expect(checkTransfer('copy', d('docs'), 'other').ok).toBe(true);
    expect(checkTransfer('copy', d('docs'), '').ok).toBe(true);
    expect(checkTransfer('copy', d('docs/sub'), 'other').ok).toBe(true);
  });
  it('フォルダを自分の中へ移せない', () => {
    expect(checkTransfer('move', d('docs'), 'docs')).toMatchObject({ ok: false });
    expect(checkTransfer('move', d('docs'), 'docs/sub')).toMatchObject({ ok: false });
    expect(checkTransfer('move', d('docs'), 'docsx').ok).toBe(true);
  });
  it('フォルダを自分の中へコピーできない', () => {
    expect(checkTransfer('copy', d('docs'), 'docs')).toMatchObject({ ok: false });
    expect(checkTransfer('copy', d('docs'), 'docs/sub')).toMatchObject({ ok: false });
    expect(checkTransfer('copy', d('docs'), 'docsx').ok).toBe(true);
  });
  it('special/ そのものは動かせない', () => {
    expect(checkTransfer('move', d('special'), 'docs')).toMatchObject({ ok: false });
  });
});

describe('planTransfer', () => {
  it('同名が無ければ作る、あれば上書き（確認が要る）', () => {
    const plan = planTransfer('copy', [f('x/a.txt'), f('x/b.txt')], 'y', entries(entry('y/b.txt')));
    expect(plan.map((p) => p.kind)).toEqual(['create', 'overwrite']);
    expect(plan[1].to).toBe('y/b.txt');
  });
  it('同じ場所への移動・コピーは何もしない（skip）', () => {
    const plan = planTransfer('move', [f('docs/a.txt')], 'docs', entries(entry('docs/a.txt')));
    expect(plan[0].kind).toBe('skip');
  });
  it('フォルダを自分の中へ移す・コピーするのは、エラーにせず何もしない（skip）', () => {
    expect(planTransfer('move', [d('docs')], 'docs', entries())[0]).toMatchObject({ kind: 'skip' });
    expect(planTransfer('move', [d('docs')], 'docs/sub', entries())[0]).toMatchObject({ kind: 'skip' });
    expect(planTransfer('copy', [d('docs')], 'docs/sub', entries())[0]).toMatchObject({ kind: 'skip' });
    expect(planTransfer('copy', [d('docs')], 'docs', entries())[0]).toMatchObject({ kind: 'skip' });
  });
  it('同じフォルダへのコピーは、名前の末尾に copy を付けた別の項目にする（あれば copy 2…）', () => {
    expect(planTransfer('copy', [f('docs/a.txt')], 'docs', entries(entry('docs/a.txt')))[0]).toMatchObject({ kind: 'create', name: 'a copy.txt', to: 'docs/a copy.txt' });
    expect(planTransfer('copy', [f('a.txt')], '', entries(entry('a.txt'), entry('a copy.txt'), entry('a copy 2.txt')))[0]).toMatchObject({ kind: 'create', to: 'a copy 3.txt' });
    expect(planTransfer('copy', [d('docs')], '', entries(entry('docs', 'dir')))[0]).toMatchObject({ kind: 'create', name: 'docs copy' });
    expect(planTransfer('copy', [f('.env')], '', entries(entry('.env')))[0]).toMatchObject({ name: '.env copy' });
    expect(planTransfer('copy', [f('a.txt')], '', null)[0].kind).toBe('blocked');
  });
  it('copyName: 使われている名前を飛ばして、次の番号にする', () => {
    expect(kit.copyName('a.txt', 'file', (n) => n === 'a copy.txt')).toBe('a copy 2.txt');
  });
  it('同名のフォルダがあれば止める', () => {
    const plan = planTransfer('copy', [f('a.txt')], 'y', entries(entry('y/a.txt', 'dir')));
    expect(plan[0]).toMatchObject({ kind: 'blocked', message: '同じ名前のフォルダがあります' });
  });
  it('移動先の一覧が無ければ止める（同名を黙って上書きしない）', () => {
    expect(planTransfer('copy', [f('a.txt')], 'y', null)[0]).toMatchObject({ kind: 'blocked' });
  });
  it('名前は、置き場所の決まり（Rules.nameError）で見る', () => {
    const strict = { ...RULES, nameError: (dir: string, name: string) => (dir === 'special' && name.includes('[') ? '使えない文字' : null) };
    expect(kit.planTransfer(strict, 'copy', [f('docs/a[1].png')], 'special', entries())[0]).toMatchObject({ kind: 'blocked', message: '使えない文字' });
    expect(kit.planTransfer(strict, 'copy', [f('docs/a (1).png')], 'special', entries())[0].kind).toBe('create');
    expect(kit.planTransfer(strict, 'copy', [f('docs/a[1].png')], 'docs2', entries())[0].kind).toBe('create');
  });
  it('special/ の中に同名（大文字・小文字のみの違いを含む）があれば、上書きせずに止める', () => {
    for (const from of ['docs/a.png', 'docs/A.png']) {
      const plan = planTransfer('copy', [f(from)], 'special', entries(entry('special/a.png')));
      expect(plan[0]).toMatchObject({ kind: 'blocked', message: '同じ名前のファイルがあります' });
    }
  });
  it('同じ項目の場所（special/ の中）は、何もしない（上書きにしない）', () => {
    const plan = planTransfer('move', [f('special/a.png')], 'special', entries(entry('special/a.png')));
    expect(plan[0].kind).toBe('skip');
  });
});

describe('runTransfer', () => {
  const api = () => ({
    move: vi.fn(async (_from: string, _to: string, _overwrite?: boolean) => entry('')),
    copy: vi.fn(async (_from: string, _to: string, _overwrite?: boolean) => entry('')),
  });

  it('コピーは、できたものを done に入れ、ほかを残す。上書きは確認してから、overwrite を真で送る', async () => {
    const a = api();
    const invalidate = vi.fn();
    const confirm = vi.fn(async () => true);
    const r = await runTransfer({
      op: 'copy',
      items: [f('x/a.txt'), f('x/b.txt')],
      destDir: 'y',
      destEntries: entries(entry('y/b.txt')),
      confirm,
      api: a,
      invalidate,
    });
    expect(a.copy).toHaveBeenNthCalledWith(1, 'x/a.txt', 'y/a.txt', false);
    expect(a.copy).toHaveBeenNthCalledWith(2, 'x/b.txt', 'y/b.txt', true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(r.done).toHaveLength(2);
    expect(invalidate).toHaveBeenCalledWith('x/a.txt');
    expect(invalidate).toHaveBeenCalledWith('y/a.txt');
  });

  it('上書きを取り消したら、送らず skipped に入れる', async () => {
    const a = api();
    const r = await runTransfer({
      op: 'move',
      items: [f('x/b.txt')],
      destDir: 'y',
      destEntries: entries(entry('y/b.txt')),
      confirm: async () => false,
      api: a,
      invalidate: () => {},
    });
    expect(a.move).not.toHaveBeenCalled();
    expect(r.declined).toHaveLength(1);
    expect(r.skipped).toHaveLength(0);
  });

  it('失敗しても残りは続け、失敗を failed に入れる', async () => {
    const a = api();
    a.copy.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'forbidden' }));
    const r = await runTransfer({
      op: 'copy',
      items: [f('x/a.txt'), f('x/b.txt')],
      destDir: 'y',
      destEntries: entries(),
      confirm: async () => true,
      api: a,
      invalidate: () => {},
    });
    expect(r.failed.map((x) => x.item.path)).toEqual(['x/a.txt']);
    expect(r.done.map((x) => x.path)).toEqual(['x/b.txt']);
    expect(transferFailure(r)).toContain('a.txt');
  });

  it('決まりに合わない項目（特別なフォルダとの間の移動）は送らず failed に入れる', async () => {
    const a = api();
    const r = await runTransfer({
      op: 'move',
      items: [f('docs/a.txt')],
      destDir: 'special',
      destEntries: entries(),
      confirm: async () => true,
      api: a,
      invalidate: () => {},
    });
    expect(a.move).not.toHaveBeenCalled();
    expect(r.failed[0].message).toContain('コピーしてください');
  });

  it('失敗がなければ transferFailure は null', async () => {
    expect(transferFailure({ done: [], applied: [], failed: [], skipped: [], declined: [] })).toBeNull();
  });
});

describe('運んだ大きさ', () => {
  const api = () => {
    const carry = async (_from: string, _to: string, _overwrite?: boolean, _signal?: AbortSignal, onBytes?: ByteProgress) => {
      onBytes?.(40, 100);
      onBytes?.(100, 100);
      return entry('');
    };
    return {
      copy: vi.fn(carry),
      move: vi.fn(async (_from: string, _to: string) => entry('')),
      size: vi.fn(async () => ({ size: 100, files: 1, dirs: 0 })),
      stat: vi.fn(async (path: string) => ({ ...entry(path), size: 100 })),
    };
  };
  const run = (op: 'copy' | 'move', a: ReturnType<typeof api>) => {
    const told: [number, number | null][] = [];
    const done = runTransfer({
      op,
      items: [d('x/dir'), f('x/b.txt')],
      destDir: 'y',
      destEntries: new Map(),
      confirm: async () => true,
      api: a,
      invalidate: () => {},
      bytes: { tell: (carried, total) => told.push([carried, total]), sizes: a },
    });
    return { told, done };
  };

  it('コピーは全部の大きさを並行して数え、運んだ分と合わせて伝える', async () => {
    const a = api();
    const { told, done } = run('copy', a);
    await done;
    expect(a.size).toHaveBeenCalledWith('x/dir', expect.any(AbortSignal));
    expect(a.stat).toHaveBeenCalledWith('x/b.txt');
    expect(told.at(-1)).toEqual([200, 200]);
  });

  it('移動は数えない（名前の付け替えは、開いているフォルダがあると失敗する）', async () => {
    const a = api();
    const { told, done } = run('move', a);
    await done;
    expect(a.size).not.toHaveBeenCalled();
    expect(a.stat).not.toHaveBeenCalled();
    expect(told).toEqual([]);
  });
});

describe('ゴミ箱の項目（仮想フォルダ）の移動・コピー', () => {
  const ENTRY = (name: string, path: string): Entry => ({ name, path, kind: 'file', size: 1, modified: 0, mime: null });
  const item = (path: string, restoreTo: string, name = restoreTo.split('/').pop()): TransferItem => ({
    path,
    kind: 'file',
    name,
    trash: { where: 'item', restoreTo },
  });
  const ALIAS = '.trash/01HZX0000000000000000000AB--report.pdf';

  it('直下の項目は、元の名前でコピーする（別名のままにしない）', () => {
    const plan = planTransfer('copy', [item(ALIAS, 'docs/report.pdf')], 'other', new Map());
    expect(plan[0]).toMatchObject({ kind: 'create', name: 'report.pdf', to: 'other/report.pdf' });
  });

  it('直下の項目は、元の場所へだけ移す（戻す）。元のパスぴったりになる', () => {
    expect(checkTransfer('move', item(ALIAS, 'docs/report.pdf'), 'docs')).toEqual({ ok: true });
    const plan = planTransfer('move', [item(ALIAS, 'docs/report.pdf')], 'docs', new Map());
    expect(plan[0]).toMatchObject({ kind: 'create', to: 'docs/report.pdf' });
  });

  it('元の場所以外へは移せない（はっきり止める。送らない）', () => {
    const c = checkTransfer('move', item(ALIAS, 'docs/report.pdf'), 'other');
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.message).toContain('docs にのみ戻せます');
    const plan = planTransfer('move', [item(ALIAS, 'docs/report.pdf')], 'other', new Map());
    expect(plan[0]!.kind).toBe('blocked');
  });

  it('元の場所が直下なら、直下へだけ戻せる', () => {
    expect(checkTransfer('move', item(ALIAS, 'report.pdf'), '')).toEqual({ ok: true });
    const c = checkTransfer('move', item(ALIAS, 'report.pdf'), 'docs');
    expect(c.ok).toBe(false);
  });

  it('special の項目は、special へ戻せる（内外の間の決まりは掛けない）', () => {
    const att = item('.trash/01HZX0000000000000000000AB--F1.png', 'special/F1.png', 'F1.png');
    expect(checkTransfer('move', att, 'special')).toEqual({ ok: true });
  });

  it('同じ名前があるときは、戻せない（上書きしない）。コピーは確認して上書き', () => {
    const dest = new Map([['report.pdf', ENTRY('report.pdf', 'docs/report.pdf')]]);
    const back = planTransfer('move', [item(ALIAS, 'docs/report.pdf')], 'docs', dest);
    expect(back[0]).toMatchObject({ kind: 'blocked' });
    expect(back[0]!.message).toContain('元の場所に同じ名前があります');
    const copy = planTransfer('copy', [item(ALIAS, 'docs/report.pdf')], 'docs', dest);
    expect(copy[0]).toMatchObject({ kind: 'overwrite', to: 'docs/report.pdf' });
  });

  it('ゴミ箱のルートは、動かせず、コピーもできない', () => {
    const root: TransferItem = { path: '.trash', kind: 'dir', trash: { where: 'root' } };
    expect(checkTransfer('move', root, '').ok).toBe(false);
    expect(checkTransfer('copy', root, 'docs').ok).toBe(false);
  });

  it('ゴミ箱の中身は、コピーはできるが、動かせない', () => {
    const inner: TransferItem = { path: '.trash/X--d/a.txt', kind: 'file', trash: { where: 'inside' } };
    expect(checkTransfer('copy', inner, 'docs')).toEqual({ ok: true });
    const c = checkTransfer('move', inner, 'docs');
    expect(c.ok).toBe(false);
  });

  it('失敗の一言は、元の名前で出す', () => {
    const msg = transferFailure({ done: [], applied: [], failed: [{ item: item(ALIAS, 'docs/report.pdf'), message: 'x' }], skipped: [], declined: [] });
    expect(msg).toContain('「report.pdf」');
    expect(msg).not.toContain('01HZX');
  });

  it('ふつうの項目の決まりは変えない（既定の操作は従来どおり）', () => {
    expect(checkTransfer('move', f('docs/a.txt'), 'other')).toEqual({ ok: true });
    expect(planTransfer('copy', [f('docs/a.txt')], 'other', new Map())[0]).toMatchObject({ kind: 'create', to: 'other/a.txt' });
  });
});

describe('runTransfer の高速化（一括 API・並列実行）', () => {
  it('copyMany があれば 1 回の呼び出しでまとめて転送し、失敗項目だけを failed に入れる', async () => {
    const copy = vi.fn();
    const copyMany = vi.fn(async (pairs: readonly { from: string; to: string; overwrite?: boolean }[]) =>
      pairs.map((p) => (p.from === 'x/bad.txt' ? { error: '権限がありません' } : { entry: entry(p.to) })),
    );
    const invalidate = vi.fn();
    const r = await runTransfer({
      op: 'copy',
      items: [f('x/a.txt'), f('x/bad.txt'), f('x/c.txt')],
      destDir: 'y',
      destEntries: entries(),
      confirm: async () => true,
      api: { move: vi.fn(), copy, copyMany },
      invalidate,
    });
    expect(copyMany).toHaveBeenCalledTimes(1);
    expect(copy).not.toHaveBeenCalled();
    expect(r.done.map((x) => x.path)).toEqual(['x/a.txt', 'x/c.txt']);
    expect(r.failed.map((x) => x.item.path)).toEqual(['x/bad.txt']);
  });
});
