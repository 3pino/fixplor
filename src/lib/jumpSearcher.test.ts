import { describe, expect, it } from 'vitest';
import type { NavEntry } from '../components/PlacesNav.svelte';
import type { SearchAnswer } from '../components/BookmarkSearch.svelte';
import { createJumpSearcher, deepNote, indexNote, type JumpDeps } from './jumpSearcher';
import { byRank, mergeRanked, type JumpFound, type JumpRequest, type JumpResult, type JumpScanRequest, type JumpScanResult } from './jump';

const entry = (key: string, label = key): NavEntry => ({ key, label, current: false, open: () => {}, openTab: () => {} });
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** 答えを、あとから手で返せる Rust の偽物 */
function setup(over: Partial<JumpDeps> = {}) {
  const searches: { req: JumpRequest; job: string; resolve: (r: JumpResult) => void; reject: (e: unknown) => void }[] = [];
  const scans: { req: JumpScanRequest; job: string; resolve: (r: JumpScanResult) => void }[] = [];
  const cancelled: string[] = [];
  const fs = {
    jumpSearch: (req: JumpRequest, job: string) => new Promise<JumpResult>((resolve, reject) => searches.push({ req, job, resolve, reject })),
    jumpScan: (req: JumpScanRequest, job: string) => new Promise<JumpScanResult>((resolve) => scans.push({ req, job, resolve })),
    cancelJob: async (job: string) => void cancelled.push(job),
  };
  const deps: JumpDeps = {
    fs,
    local: 'local',
    android: false,
    items: (es) => es.map((e) => ({ key: e.key, place: 'local', dir: e.key.replace(/^visit:/, ''), names: [e.label], freq: e.key.startsWith('visit:') ? 3 : null })),
    anchors: () => [{ place: 'local', dir: 'home/me', kind: 'here' }],
    here: () => ({ place: 'local', dir: 'home/me' }),
    foundEntry: (dir) => entry(`index:${dir}`, dir.split('/').at(-1)),
    limit: 100,
    ...over,
  };
  const answers: SearchAnswer[] = [];
  const run = (words: string[], entries: NavEntry[], deep = false) => createJumpSearcher(deps)({ words, entries, deep }, (a) => answers.push(a));
  return { searches, scans, cancelled, answers, run, deps };
}

const item = (key: string, tier: number, score = 0): JumpFound => ({ key, dir: null, tier, score });
const found = (dir: string, tier: number, score = 0): JumpFound => ({ key: '', dir, tier, score });
const keys = (a: SearchAnswer | undefined): string[] => (a?.hits ?? []).map((e) => e.key);
const ready = { state: 'ready', count: 1 } as const;

describe('並べ方の比較（点数の式は持たない）', () => {
  it('段が小さいものが先、同じ段なら点数が高いものが先', () => {
    expect(byRank({ tier: 1, score: 0 }, { tier: 2, score: 9 })).toBeLessThan(0);
    expect(byRank({ tier: 2, score: 1 }, { tier: 2, score: 3 })).toBeGreaterThan(0);
  });

  it('いくつかの答えを 1 つに合わせる: 段・点数の順。同じなら先に渡したほう。同じ id は 1 つだけ。上限まで', () => {
    const a = [item('a', 2, 1), item('b', 1, 0)];
    const b = [found('x', 1, 5), found('y', 2, 1), item('a', 9, 9)];
    const got = mergeRanked([a, b], (f) => f.key || `index:${f.dir}`, 10);
    expect(got.map((f) => f.key || f.dir)).toEqual(['x', 'b', 'a', 'y']);
    expect(mergeRanked([a, b], (f) => f.key || `index:${f.dir}`, 2).length).toBe(2);
  });
});

describe('探索', () => {
  it('語があるとき: 先に候補だけを出し、インデックスを合わせた答えが来たら並びを置き換える（Rust の並び順のまま）', async () => {
    const t = setup();
    t.run(['mu'], [entry('visit:home/me/music'), entry('doc')]);
    expect(t.searches.map((s) => s.req.index)).toEqual([false, true]);
    expect(t.searches[0].req).toMatchObject({ words: ['mu'], local: 'local', exclude: ['home/me/music', 'doc', 'home/me'], limit: 100 });
    // 候補だけの答え（まだ続きがある）
    t.searches[0].resolve({ hits: [item('visit:home/me/music', 1, 2)], index: ready });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['visit:home/me/music']);
    expect(t.answers.at(-1)?.done).toBe(false);
    // インデックスも含めた答えで置き換える
    t.searches[1].resolve({ hits: [item('visit:home/me/music', 1, 2), found('srv/music', 4)], index: { state: 'first', count: 5 } });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['visit:home/me/music', 'index:srv/music']);
    expect(t.answers.at(-1)?.done).toBe(true);
    expect(t.answers.at(-1)?.note).toContain('作成中');
  });

  it('インデックスの答えが先に来たら、あとから来た候補だけの答えで上書きしない', async () => {
    const t = setup();
    t.run(['mu'], [entry('visit:a')]);
    t.searches[1].resolve({ hits: [item('visit:a', 1), found('srv/mu', 4)], index: ready });
    await flush();
    t.searches[0].resolve({ hits: [item('visit:a', 1)], index: ready });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['visit:a', 'index:srv/mu']);
  });

  it('語が空のとき: 候補だけ。インデックスは探さず、すぐ終わる', async () => {
    const t = setup();
    t.run([], [entry('visit:a'), entry('visit:b')]);
    expect(t.searches.map((s) => s.req.index)).toEqual([false]);
    t.searches[0].resolve({ hits: [item('visit:b', 1, 5), item('visit:a', 1, 1)], index: { state: 'first', count: 0 } });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['visit:b', 'visit:a']);
    expect(t.answers.at(-1)).toMatchObject({ done: true, note: '' });
  });

  it('次の入力・閉じたときの中止: 動いている処理を止め、あとから来た答えは捨てる', async () => {
    const t = setup();
    const stop = t.run(['a'], [entry('visit:a')]);
    const jobs = t.searches.map((s) => s.job);
    expect(new Set(jobs).size).toBe(2);
    t.searches[0].resolve({ hits: [item('visit:a', 1)], index: ready });
    await flush();
    const before = t.answers.length;
    stop();
    // 終わっていない処理だけ止める
    expect(t.cancelled).toEqual([jobs[1]]);
    t.searches[1].resolve({ hits: [item('visit:a', 1), found('x/a', 4)], index: ready });
    await flush();
    expect(t.answers.length).toBe(before);
  });

  it('インデックスの探索が失敗しても、候補の答えは残して終わる', async () => {
    const t = setup();
    t.run(['a'], [entry('visit:a')]);
    t.searches[0].resolve({ hits: [item('visit:a', 1)], index: ready });
    t.searches[1].reject(new Error('boom'));
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['visit:a']);
    expect(t.answers.at(-1)?.done).toBe(true);
  });

  it('候補のフォルダといま見ているフォルダは、インデックスの結果から外すよう依頼する', async () => {
    const t = setup();
    t.run(['o'], [entry('visit:home/me/old'), entry('visit:home/me/other')]);
    expect(t.searches[1].req.exclude).toEqual(['home/me/old', 'home/me/other', 'home/me']);
  });

  it('Rust が返さなかった候補・置き場所の外のフォルダは出さない', async () => {
    const t = setup();
    t.run(['a'], [entry('visit:a')]);
    t.searches[0].resolve({ hits: [item('visit:a', 1), item('visit:unknown', 1)], index: ready });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['visit:a']);
  });
});

describe('ネットワークのインデックス', () => {
  it('空欄では使わず、候補を別に並べ、更新してもローカルの走査は再実行しない', async () => {
    let entries = [entry('nas:seen', 'new visited'), entry('nas:here'), entry('nas:new')];
    const listeners = new Set<() => void>();
    const t = setup({
      items: (es) => es.map((e) => ({ key: e.key, place: 'nas', dir: e.key.split(':')[1], names: [e.label], freq: null })),
      network: {
        entries: () => entries,
        building: () => false,
        subscribe: (listen) => {
          listeners.add(listen);
          return () => { listeners.delete(listen); };
        },
      },
    });
    t.run([], [])();
    expect(t.searches).toHaveLength(1);
    expect(listeners.size).toBe(0);
    const stop = t.run(['new'], [entry('visit:seen')], true);
    expect(t.searches[3].req.items.map((x) => x.key)).toEqual(['nas:new']);
    expect(t.scans).toHaveLength(1);
    t.searches[3].resolve({ hits: [item('nas:new', 2)], index: ready });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['nas:new']);
    entries = [entry('nas:next', 'new folder')];
    for (const listen of listeners) listen();
    expect(keys(t.answers.at(-1))).toEqual([]);
    expect(t.searches).toHaveLength(5);
    expect(t.scans).toHaveLength(1);
    stop();
    expect(listeners.size).toBe(0);
  });
});

describe('現在のフォルダ以下を探す', () => {
  it('チェックがあり、語があって、このデバイスのフォルダを見ているときだけ走査する。結果は同じ並びに合わせる', async () => {
    const t = setup();
    t.run(['a'], [entry('visit:a')], false);
    expect(t.scans).toEqual([]);
    t.run([], [entry('visit:a')], true);
    expect(t.scans).toEqual([]);
    const t2 = setup({ here: () => ({ place: 'nas', dir: 'x' }) });
    t2.run(['a'], [], true);
    expect(t2.scans).toEqual([]);
    const t3 = setup({ here: () => ({ place: 'local', dir: '' }) });
    t3.run(['a'], [], true);
    expect(t3.scans).toEqual([]);

    const t4 = setup();
    t4.run(['a'], [entry('visit:a')], true);
    expect(t4.scans.length).toBe(1);
    expect(t4.scans[0].req).toMatchObject({ words: ['a'], root: 'home/me', local: 'local', limit: 100 });
    t4.searches[0].resolve({ hits: [item('visit:a', 3, 1)], index: ready });
    await flush();
    // 走査の途中は、その案内を出し、まだ終わらない
    expect(t4.answers.at(-1)?.note).toBe('検索中');
    expect(t4.answers.at(-1)?.done).toBe(false);
    t4.searches[1].resolve({ hits: [item('visit:a', 3, 1)], index: ready });
    t4.scans[0].resolve({ hits: [found('home/me/x/a', 2, 1), found('home/me/y/a', 3, 0)], stopped: 'time', visited: 10 });
    await flush();
    const last = t4.answers.at(-1)!;
    expect(keys(last)).toEqual(['index:home/me/x/a', 'visit:a', 'index:home/me/y/a']);
    expect(last.done).toBe(true);
    expect(last.note).toBe('検索停止中');
  });

  it('走査も中止できる', async () => {
    const t = setup();
    const stop = t.run(['a'], [], true);
    const scanJob = t.scans[0].job;
    stop();
    expect(t.cancelled).toContain(scanJob);
    t.scans[0].resolve({ hits: [found('home/me/a', 1)], stopped: 'cancelled', visited: 1 });
    await flush();
    expect(t.answers).toEqual([]);
  });
});

describe('案内の文', () => {
  it('インデックス: 初めて作っている最中・まだ無いときだけ。Android にはインデックスが無いので、案内は出さない', () => {
    expect(indexNote('ready', false)).toBe('');
    expect(indexNote('rebuilding', false)).toBe('');
    expect(indexNote('first', false)).toContain('作成中');
    expect(indexNote('none', false)).toContain('まだありません');
    expect(indexNote('none', true)).toBe('');
  });

  it('走査: 途中・上限で止めた・最後まで（上限の種類は出さない）', () => {
    expect(deepNote(null, true)).toBe('検索中');
    expect(deepNote('time', false)).toBe('検索停止中');
    expect(deepNote('dirs', false)).toBe('検索停止中');
    expect(deepNote(null, false)).toBe('');
  });
});
