// フォルダごとの表示（explorerDirs）の純粋な部品のテスト。件数・並び・継承・古い保存の読み替え。
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DIR_VIEW,
  inheritedDirView,
  markDetailsBelowGrid,
  parseDirViewMap,
  parseView,
  VIEW_LABELS,
  VIEW_MODES,
  withDirView,
  type DirView,
  type DirViewMap,
} from './dirs';
import { parentOf } from './path';

const GRID: DirView = { view: 'grid', sortKey: 'modified', sortOrder: 'desc' };


describe('parseDirViewMap（保存された値を読む）', () => {
  it('知らない値・型の違う値は捨て、残りは順番のまま。古い「一覧」は詳細として読む', () => {
    const map = parseDirViewMap({
      a: { view: 'hologram', sortKey: 'name', sortOrder: 'asc' },
      b: 3,
      c: { view: 'list', sortKey: 'size', sortOrder: 'desc' },
      d: { view: 'grid', sortKey: 'name', sortOrder: 'asc', extra: 1 },
    });
    expect(Object.keys(map)).toEqual(['c', 'd']);
    expect(map.c).toEqual({ view: 'details', sortKey: 'size', sortOrder: 'desc' });
  });

  it('keeps the mark when it is true or false', () => {
    const order = { sortKey: 'name', sortOrder: 'asc' };
    const map = parseDirViewMap({
      a: { view: 'details', viewChosen: true, ...order },
      b: { view: 'details', viewChosen: 'true', ...order },
      c: { view: 'grid', viewChosen: false, ...order },
    });
    expect(map).toEqual({ a: { view: 'details', viewChosen: true, ...order }, b: { view: 'details', ...order }, c: { view: 'grid', viewChosen: false, ...order } });
  });

  it('オブジェクトでない値（配列・null・文字列）は空', () => {
    expect(parseDirViewMap(null)).toEqual({});
    expect(parseDirViewMap([1, 2])).toEqual({});
    expect(parseDirViewMap('x')).toEqual({});
  });

  it('件数・大きさでは捨てない（1000 フォルダ、長いパスも）', () => {
    const big: Record<string, DirView> = {};
    for (let i = 0; i < 1000; i++) big[`${'あ'.repeat(120)}${i}`] = DEFAULT_DIR_VIEW;
    expect(parseDirViewMap(big)).toEqual(big);
  });
});

describe('withDirView（変えたものを最後に置く）', () => {
  it('同じフォルダを変えると、そのフォルダが末尾に来る（元の map は変えない）', () => {
    const base: DirViewMap = { a: DEFAULT_DIR_VIEW, b: DEFAULT_DIR_VIEW };
    const next = withDirView(base, 'a', GRID);
    expect(Object.keys(next)).toEqual(['b', 'a']);
    expect(next.a).toEqual(GRID);
    expect(base.a).toEqual(DEFAULT_DIR_VIEW);
  });

  it('いくつ変えても、前に選んだものは残る', () => {
    let map: DirViewMap = {};
    for (let i = 0; i < 1000; i++) map = withDirView(map, `d${i}`, GRID);
    expect(Object.keys(map)).toHaveLength(1000);
    expect(map.d0).toEqual(GRID);
  });
});

describe('inheritedDirView（決めていないフォルダは、上のフォルダに従う）', () => {
  it('いちばん近い上の設定。どこにも無ければ既定', () => {
    const map: DirViewMap = { docs: GRID, '': { view: 'details', sortKey: 'size', sortOrder: 'asc' } };
    expect(inheritedDirView(map, 'docs/a/b', parentOf)).toEqual(GRID);
    expect(inheritedDirView(map, 'other', parentOf)).toEqual({ view: 'details', sortKey: 'size', sortOrder: 'asc' });
    expect(inheritedDirView({}, 'x/y', parentOf)).toEqual(DEFAULT_DIR_VIEW);
    // 名前が前方一致するだけのフォルダには効かない
    expect(inheritedDirView({ docs: GRID }, 'docsx', parentOf)).toEqual(DEFAULT_DIR_VIEW);
  });
});

describe('markDetailsBelowGrid', () => {
  it('marks only a "details" without a mark that is below a "grid" without a mark', () => {
    const order = { sortKey: 'name', sortOrder: 'asc' } as const;
    const details = { view: 'details', ...order } as const;
    const grid = { view: 'grid', ...order } as const;
    const map: DirViewMap = {
      a: details,
      'a/pics': grid,
      'a/pics/x/y': details,
      'a/pics/sorted': { ...details, viewChosen: false },
      b: { ...grid, viewChosen: true },
      'b/c': details,
      'b/d': { ...grid, viewChosen: false },
      'b/d/e': details,
    };
    const marked = markDetailsBelowGrid(map, parentOf);
    expect(Object.keys(marked)).toEqual(Object.keys(map));
    expect(marked).toEqual({ ...map, 'a/pics/x/y': { ...details, viewChosen: true } });
  });
});

describe('default view (folders where no view was chosen)', () => {
  it('is the one passed in when no view was chosen anywhere (details when left out)', () => {
    expect(inheritedDirView({}, 'x/y', parentOf).view).toBe('details');
    expect(inheritedDirView({}, 'x/y', parentOf, 'grid')).toEqual({ ...DEFAULT_DIR_VIEW, view: 'grid' });
  });

  it('prefers the view chosen in the folder, then one chosen above, then the default; the order comes from the nearest entry', () => {
    const map: DirViewMap = {
      docs: { view: 'details', viewChosen: true, sortKey: 'size', sortOrder: 'desc' },
      'docs/a/b': { view: 'grid', sortKey: 'name', sortOrder: 'asc' },
      'docs/a': { view: 'details', sortKey: 'modified', sortOrder: 'desc' },
      pics: { view: 'details', sortKey: 'kind', sortOrder: 'asc' },
    };
    expect(inheritedDirView(map, 'docs/a/b', parentOf, 'grid')).toEqual({ view: 'grid', sortKey: 'name', sortOrder: 'asc' });
    // an unmarked details chooses nothing: the view is the one chosen at docs, above
    expect(inheritedDirView(map, 'docs/a', parentOf, 'grid')).toEqual({ view: 'details', sortKey: 'modified', sortOrder: 'desc' });
    // no chosen view above either: the default
    expect(inheritedDirView(map, 'pics/x', parentOf, 'grid')).toEqual({ view: 'grid', sortKey: 'kind', sortOrder: 'asc' });
  });

  it('takes the stored view of the nearest entry when the host passes no default', () => {
    const map: DirViewMap = {
      docs: { view: 'grid', sortKey: 'name', sortOrder: 'asc' },
      'docs/a': { view: 'details', sortKey: 'size', sortOrder: 'desc' },
    };
    expect(inheritedDirView(map, 'docs/a/b', parentOf)).toEqual({ view: 'details', sortKey: 'size', sortOrder: 'desc' });
  });

  it('treats a folder named like an object member (constructor) as one with nothing stored', () => {
    expect(inheritedDirView({}, 'constructor', parentOf, 'grid')).toEqual({ ...DEFAULT_DIR_VIEW, view: 'grid' });
  });

  it('has a name for every view type and reads no unknown value', () => {
    expect(VIEW_MODES).toEqual(['details', 'grid']);
    expect(VIEW_MODES.map((v) => VIEW_LABELS[v])).toEqual(['詳細', 'アイコン']);
    expect(VIEW_MODES.map((v) => parseView(v))).toEqual(['details', 'grid']);
    for (const v of ['hologram', '', null, undefined, 1]) expect(parseView(v)).toBeNull();
  });
});
