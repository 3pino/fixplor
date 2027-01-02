import { describe, expect, it, vi } from 'vitest';
import { ByteTally, countSizes } from './bytes';

function tally() {
  const told: [number, number | null][] = [];
  return { told, tally: new ByteTally((done, total) => told.push([done, total])) };
}

describe('運んだ大きさ', () => {
  it('最初のバイトまで何も伝えない。全体は、すべての項目の大きさが分かってから伝える', () => {
    const { told, tally: t } = tally();
    t.item('a');
    t.item('b');
    t.size('a', 100);
    const first = t.call('a');
    first(0, 100);
    expect(told).toEqual([]);
    first(60, 100);
    t.size('b', 50);
    first(100, 100);
    expect(told).toEqual([[60, null], [60, 150], [100, 150]]);
  });

  it('1 つの項目を何回かの呼び出しで運ぶと足し合わせる。やり直した呼び出しは、二重に数えない', () => {
    const { told, tally: t } = tally();
    t.item('dir');
    t.size('dir', 300);
    const a = t.call();
    const b = t.call();
    a(80, 100);
    b(200, 200);
    a(20, 100);
    a(100, 100);
    expect(told).toEqual([[80, 300], [280, 300], [220, 300], [300, 300]]);
  });

  it('項目の分かっていない運び方は、運んだ分だけを伝える', () => {
    const { told, tally: t } = tally();
    t.call()(10, 100);
    expect(told).toEqual([[10, null]]);
  });

  it('フォルダは中身を数え、ファイルは 1 件を調べる。数えられない項目があれば、全体は分からない', async () => {
    const { told, tally: t } = tally();
    const api = {
      size: vi.fn(async (path: string) => {
        if (path === 'huge') throw new Error('too large');
        return { size: 10, files: 1, dirs: 0 };
      }),
      stat: vi.fn(async (path: string) => ({ name: path, path, kind: 'file' as const, size: 5, modified: 0, mime: null })),
    };
    const items = [{ path: 'd', kind: 'dir' as const }, { path: 'f', kind: 'file' as const }, { path: 'huge', kind: 'dir' as const }];
    for (const { path } of items) t.item(path);
    await countSizes(api, items, t, new AbortController().signal);
    t.call()(1, 1);
    expect(told).toEqual([[1, null]]);
    t.size('huge', 100);
    expect(told.at(-1)).toEqual([1, 115]);
  });

  it('止めたら、数えるのをやめる', async () => {
    const stop = new AbortController();
    stop.abort();
    const api = { size: vi.fn(), stat: vi.fn() };
    await countSizes(api, [{ path: 'd', kind: 'dir' }], tally().tally, stop.signal);
    expect(api.size).not.toHaveBeenCalled();
  });
});
