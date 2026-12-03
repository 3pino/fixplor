import { describe, expect, it } from 'vitest';
import { ancestorsOf, parentScorer, rankByParents } from './jumpRank';
import { visitScore, type Visit } from './visits.svelte';

const NOW = 1_700_000_000_000;
const visit = (place: string, dir: string, count: number): Visit => ({ place, dir, count, last: NOW - 1000 });
/** 1 時間以内に訪れたので、点数は 回数 × 4 */
const score = (count: number): number => visitScore({ count, last: NOW - 1000 }, NOW);

describe('ancestorsOf', () => {
  it('近い順の親。いちばん上（空）は含めない', () => {
    expect(ancestorsOf('C:/Program Files/Git/user/bin')).toEqual(['C:/Program Files/Git/user', 'C:/Program Files/Git', 'C:/Program Files', 'C:']);
    expect(ancestorsOf('/home/me/docs')).toEqual(['/home/me', '/home']);
    expect(ancestorsOf('home/me')).toEqual(['home']);
    expect(ancestorsOf('home')).toEqual([]);
    expect(ancestorsOf('')).toEqual([]);
    expect(ancestorsOf('a/b/')).toEqual(['a']);
  });
});

describe('親の点数', () => {
  it('いちばん近い親を 1、その上を 1/2、さらに上を 1/4 … として足す', () => {
    const v = [visit('local', 'P/Git/user', 3), visit('local', 'P/Git', 2), visit('local', 'P', 8)];
    const at = parentScorer(v, NOW);
    expect(at('local', 'P/Git/user/bin')).toBeCloseTo(score(3) + score(2) / 2 + score(8) / 4);
    // 親が間にひとつ開いたことのないフォルダでも、距離は数える
    expect(at('local', 'P/Git/user/bin/x')).toBeCloseTo(0 + score(3) / 2 + score(2) / 4 + score(8) / 8);
  });

  it('開いたことのある親が無ければ 0。ほかの置き場所の履歴は使わない。フォルダ自身の点数は足さない', () => {
    const v = [visit('local', 'a/b', 5), visit('nas', 'a', 9)];
    const at = parentScorer(v, NOW);
    expect(at('local', 'x/y')).toBe(0);
    expect(at('local', 'a/b')).toBe(0);
    expect(at('local', 'a/b/c')).toBeCloseTo(score(5));
    expect(at('nas', 'a/b/c')).toBeCloseTo(score(9) / 2);
  });

  it('高い順に並べる。同点は、渡された順のまま', () => {
    const v = [visit('local', 'work', 5), visit('local', 'play', 1)];
    const items = ['x/none1', 'work/p', 'x/none2', 'play/p'].map((dir) => ({ dir }));
    const got = rankByParents(items, (i) => ({ place: 'local', dir: i.dir }), v, NOW).map((i) => i.dir);
    expect(got).toEqual(['work/p', 'play/p', 'x/none1', 'x/none2']);
  });

  it('近い親の点数が、遠い親の大きな点数に勝つこともある（1/2 ずつ減る）', () => {
    const v = [visit('local', 'a/b', 3), visit('local', 'a', 5)];
    // a/b/c: 3 + 5/2 = 5.5 回分、a/x/y: 5/2 = 2.5 回分
    const got = rankByParents(['a/x/y', 'a/b/c'], (d) => ({ place: 'local', dir: d }), v, NOW);
    expect(got).toEqual(['a/b/c', 'a/x/y']);
  });
});
