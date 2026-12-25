// フォルダごとの表示（explorerDirs）の純粋な部品のテスト。上限・並び・継承・古い保存の読み替え。
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DIR_VIEW,
  EXPLORER_DIRS_MAX,
  EXPLORER_DIRS_MAX_BYTES,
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

  it('上限（200 件）を超えたら、先頭（古いもの）から捨てる', () => {
    const big: Record<string, DirView> = {};
    for (let i = 0; i < EXPLORER_DIRS_MAX + 5; i++) big[`d${i}`] = DEFAULT_DIR_VIEW;
    const map = parseDirViewMap(big);
    expect(Object.keys(map)).toHaveLength(EXPLORER_DIRS_MAX);
    expect(map).not.toHaveProperty('d0');
    expect(map).toHaveProperty(`d${EXPLORER_DIRS_MAX + 4}`);
  });
});

describe('withDirView（変えたものを最後に置き、上限に収める）', () => {
  it('同じフォルダを変えると、そのフォルダが末尾に来る（元の map は変えない）', () => {
    const base: DirViewMap = { a: DEFAULT_DIR_VIEW, b: DEFAULT_DIR_VIEW };
    const next = withDirView(base, 'a', GRID);
    expect(Object.keys(next)).toEqual(['b', 'a']);
    expect(next.a).toEqual(GRID);
    expect(base.a).toEqual(DEFAULT_DIR_VIEW);
  });

  it('件数の上限（200）を超えたら、いちばん古く変えたものを捨てる', () => {
    let map: DirViewMap = {};
    for (let i = 0; i < EXPLORER_DIRS_MAX; i++) map = withDirView(map, `d${i}`, DEFAULT_DIR_VIEW);
    expect(Object.keys(map)).toHaveLength(EXPLORER_DIRS_MAX);
    map = withDirView(map, 'new', GRID);
    expect(Object.keys(map)).toHaveLength(EXPLORER_DIRS_MAX);
    expect(map).not.toHaveProperty('d0');
    expect(map).toHaveProperty('d1');
    expect(map.new).toEqual(GRID);
  });

  it('大きさの上限（24 KiB）を超えたら、古いものから捨てて上限の内に収める', () => {
    const long = 'x'.repeat(400);
    let map: DirViewMap = {};
    for (let i = 0; i < 150; i++) map = withDirView(map, `${long}${i}`, DEFAULT_DIR_VIEW);
    expect(new TextEncoder().encode(JSON.stringify(map)).length).toBeLessThanOrEqual(EXPLORER_DIRS_MAX_BYTES);
    expect(map).toHaveProperty(`${long}149`);
    expect(map).not.toHaveProperty(`${long}0`);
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

describe('大きさの予算（UTF-8 のバイト・長いパス・日本語のパス）', () => {
  it('日本語の長いパスでも、件数と UTF-8 の大きさの両方が上限の内に収まり、新しいものは残る', () => {
    const name = 'あ'.repeat(120); // 1 文字 3 バイト → 1 件 360 バイト超
    let map: DirViewMap = {};
    for (let i = 0; i < 200; i++) {
      map = withDirView(map, `${name}${i}`, GRID);
      const bytes = new TextEncoder().encode(JSON.stringify(map)).length;
      expect(bytes).toBeLessThanOrEqual(EXPLORER_DIRS_MAX_BYTES);
      expect(Object.keys(map).length).toBeLessThanOrEqual(EXPLORER_DIRS_MAX);
    }
    expect(Object.keys(map).length).toBeLessThan(200);
    expect(map).toHaveProperty(`${name}199`);
    expect(map).not.toHaveProperty(`${name}0`);
  });

  it('1 件だけでも大きさの上限を超えるものは保存しない（サーバーに送れない値を作らない）', () => {
    const huge = 'x'.repeat(EXPLORER_DIRS_MAX_BYTES * 2);
    const map = withDirView({}, huge, DEFAULT_DIR_VIEW);
    expect(map).toEqual({});
  });
});
