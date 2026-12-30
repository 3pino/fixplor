import { describe, expect, it } from 'vitest';
import type { NavEntry } from '../components/PlacesNav.svelte';
import type { SearchAnswer } from '../components/BookmarkSearch.svelte';
import { createJumpSearcher, indexNote, type JumpDeps } from './jumpSearcher';
import { byRank, jumpQuery, matchesJumpEntry, mergeRanked, type JumpFound, type JumpRequest, type JumpResult } from './jump';
import type { NetworkFound } from './networkJumpIndex';

const entry = (key: string, label = key): NavEntry => ({ key, label, current: false, open: () => {}, openTab: () => {} });

describe('jump search in WSL', () => {
  it('finds a shown WSL path by `\\\\wsl.localhost`, `\\\\wsl$` and `/` input', () => {
    const repos = { label: 'repos', title: '\\\\wsl.localhost\\Ubuntu\\home\\sanpino\\repos' };
    for (const text of ['\\\\wsl.localhost\\Ubuntu\\home', '\\\\wsl$\\Ubuntu\\home', '//wsl$/ubuntu/home', 'wsl.loc repos', 'sanpino/repos']) {
      expect(matchesJumpEntry(repos, jumpQuery(text)), text).toBe(true);
    }
    expect(matchesJumpEntry(repos, jumpQuery('\\\\wsl$\\Debian'))).toBe(false);
    // bookmark search keeps `\\` in the path
    expect(matchesJumpEntry(repos, ['\\\\wsl$\\ubuntu'], false)).toBe(true);
    expect(matchesJumpEntry({ label: 'a', title: 'C:\\a' }, jumpQuery('wsl$'))).toBe(false);
  });
});
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** 答えを、あとから手で返せる Rust の偽物 */
function setup(over: Partial<JumpDeps> = {}) {
  const searches: { req: JumpRequest; job: string; resolve: (r: JumpResult) => void; reject: (e: unknown) => void }[] = [];
  const cancelled: string[] = [];
  const fs = {
    jumpSearch: (req: JumpRequest, job: string) => new Promise<JumpResult>((resolve, reject) => searches.push({ req, job, resolve, reject })),
    cancelJob: async (job: string) => void cancelled.push(job),
  };
  const deps: JumpDeps = {
    fs,
    local: 'local',
    android: false,
    items: (es) => es.map((e) => ({ key: e.key, place: 'local', dir: e.key.replace(/^visit:/, ''), names: [e.label], freq: e.key.startsWith('visit:') ? 3 : null })),
    anchors: () => [{ place: 'local', dir: 'home/me', kind: 'here' }],
    here: () => ({ place: 'local', dir: 'home/me' }),
    foundEntry: (dir, file) => ({ ...entry(`index:${dir}`, dir.split('/').at(-1)), ...(file ? { file } : {}) }),
    limit: 100,
    ...over,
  };
  const answers: SearchAnswer[] = [];
  const run = (words: string[], entries: NavEntry[], dirsOnly = false) => createJumpSearcher(deps)({ words, entries, dirsOnly }, (a) => answers.push(a));
  return { searches, cancelled, answers, run, deps };
}

const item = (key: string, score = 0): JumpFound => ({ key, dir: null, score });
const found = (dir: string, score = 0): JumpFound => ({ key: '', dir, score });
const keys = (a: SearchAnswer | undefined): string[] => (a?.hits ?? []).map((e) => e.key);
const ready = { state: 'ready', count: 1 } as const;

describe('並べ方の比較（点数の式は持たない）', () => {
  it('点数が高いものが先', () => {
    expect(byRank({ score: 9 }, { score: 1 })).toBeLessThan(0);
    expect(byRank({ score: 1 }, { score: 3 })).toBeGreaterThan(0);
  });

  it('いくつかの答えを 1 つに合わせる: 点数の順。同じなら先に渡したほう。同じ id は 1 つだけ。上限まで', () => {
    const a = [item('a', 1), item('b', 9)];
    const b = [found('x', 5), found('z', 5), found('y', 3), item('a', 99)];
    const got = mergeRanked([a, b], (f) => f.key || `index:${f.dir}`, 10);
    expect(got.map((f) => f.key || f.dir)).toEqual(['a', 'b', 'x', 'z', 'y']);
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
    t.searches[0].resolve({ hits: [item('visit:home/me/music', 2)], index: ready });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['visit:home/me/music']);
    expect(t.answers.at(-1)?.done).toBe(false);
    // インデックスも含めた答えで置き換える
    t.searches[1].resolve({ hits: [item('visit:home/me/music', 2), found('srv/music')], index: { state: 'first', count: 5 } });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['visit:home/me/music', 'index:srv/music']);
    expect(t.answers.at(-1)?.done).toBe(true);
    expect(t.answers.at(-1)?.note).toContain('作成中');
  });

  it('インデックスの答えが先に来たら、あとから来た候補だけの答えで上書きしない', async () => {
    const t = setup();
    t.run(['mu'], [entry('visit:a')]);
    t.searches[1].resolve({ hits: [item('visit:a', 1), found('srv/mu')], index: ready });
    await flush();
    t.searches[0].resolve({ hits: [item('visit:a', 1)], index: ready });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['visit:a', 'index:srv/mu']);
  });

  it('語が空のとき: 候補だけ。インデックスは探さず、すぐ終わる', async () => {
    const t = setup();
    t.run([], [entry('visit:a'), entry('visit:b')]);
    expect(t.searches.map((s) => s.req.index)).toEqual([false]);
    t.searches[0].resolve({ hits: [item('visit:b', 5), item('visit:a', 1)], index: { state: 'first', count: 0 } });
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
    t.searches[1].resolve({ hits: [item('visit:a', 1), found('x/a')], index: ready });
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

/** 答えを手で返せる、ネットワークのインデックスの偽物 */
function fakeNetwork(partial: string[] = []) {
  const searches: { req: Parameters<NonNullable<JumpDeps['network']>['search']>[0]; job: string; resolve: (r: NetworkFound) => void }[] = [];
  const listeners = new Set<() => void>();
  const network: NonNullable<JumpDeps['network']> = {
    search: (req, job) => new Promise((resolve) => searches.push({ req, job, resolve })),
    entry: (hit) => entry(`network-index:${hit.place}\n${hit.path}`, hit.path),
    building: () => false,
    partial: () => partial,
    subscribe: (listen) => {
      listeners.add(listen);
      return () => { listeners.delete(listen); };
    },
  };
  const changed = () => { for (const listen of listeners) listen(); };
  return { network, searches, listeners, changed };
}
const hit = (path: string, score = 0) => ({ place: 'nas', path, file: false, score });

describe('ネットワークのインデックス', () => {
  it('空欄では使わず、候補のフォルダを外すよう依頼し、変わってもローカルの検索はやり直さない', async () => {
    const nas = fakeNetwork();
    const t = setup({ network: nas.network });
    t.run([], [])();
    expect(nas.searches).toHaveLength(0);
    expect(nas.listeners.size).toBe(0);
    const stop = t.run(['new'], [entry('visit:seen')], true);
    expect(nas.searches[0].req).toMatchObject({ words: ['new'], dirsOnly: true, exclude: [['local', 'seen'], ['local', 'home/me']], limit: 100 });
    t.searches[2].resolve({ hits: [], index: ready });
    await flush();
    expect(t.answers.at(-1)?.done).toBe(false);
    nas.searches[0].resolve({ hits: [hit('new', 2)], more: false });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['network-index:nas\nnew']);
    expect(t.answers.at(-1)?.done).toBe(true);

    // 探索中の変化は、まとめて 1 回だけ探し直す
    nas.changed();
    nas.changed();
    nas.changed();
    expect(nas.searches).toHaveLength(2);
    nas.searches[1].resolve({ hits: [hit('next')], more: true });
    await flush();
    expect(keys(t.answers.at(-1))).toEqual(['network-index:nas\nnext']);
    expect(t.answers.at(-1)?.more).toBe(true);
    expect(nas.searches).toHaveLength(3);
    expect(t.searches).toHaveLength(3);
    stop();
    expect(nas.listeners.size).toBe(0);
    expect(t.cancelled).toContain(nas.searches[2].job);
  });
});

describe('出していない候補・インデックスに無い場所', () => {
  it('Rust に続きがあるとき・合わせて上限を超えるときは more。語が無い一覧（履歴）は別', async () => {
    const t = setup({ limit: 2 });
    t.run(['a'], []);
    t.searches[1].resolve({ hits: [found('a1'), found('a2')], index: ready });
    await flush();
    expect(t.answers.at(-1)).toMatchObject({ more: false });
    t.run(['a'], []);
    t.searches[3].resolve({ hits: [found('a1'), found('a2')], more: true, index: ready });
    await flush();
    expect(t.answers.at(-1)).toMatchObject({ more: true });
    t.run([], [entry('visit:a'), entry('visit:b'), entry('visit:c')]);
    t.searches[4].resolve({ hits: [item('visit:a'), item('visit:b')], more: true, index: ready });
    await flush();
    expect(t.answers.at(-1)).toMatchObject({ more: false });
  });

  it('一部が入っていない置き場所があれば、その名前を案内に出す。語が無いときは出さない', async () => {
    const t = setup({ network: fakeNetwork(['NAS']).network });
    t.run(['a'], []);
    t.searches[1].resolve({ hits: [], index: ready });
    await flush();
    expect(t.answers.at(-1)?.note).toBe('NAS の一部はインデックスにありません');
    t.run([], []);
    t.searches[2].resolve({ hits: [], index: ready });
    await flush();
    expect(t.answers.at(-1)?.note).toBe('');
  });
});

it('インデックスが返したファイルの種類を候補へ引き継ぐ', async () => {
  const t = setup();
  t.run(['report'], []);
  t.searches[1].resolve({ hits: [{ ...found('work/report.txt'), file: true }], index: ready });
  await flush();
  expect(t.answers.at(-1)?.hits).toMatchObject([{ label: 'report.txt', file: true }]);
});

describe('案内の文', () => {
  it('インデックス: 初めて作っている最中・まだ無いときだけ。Android にはインデックスが無いので、案内は出さない', () => {
    expect(indexNote('ready', false)).toBe('');
    expect(indexNote('rebuilding', false)).toBe('');
    expect(indexNote('first', false)).toContain('作成中');
    expect(indexNote('none', false)).toContain('まだありません');
    expect(indexNote('none', true)).toBe('');
  });

});
