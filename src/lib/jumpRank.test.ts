import { describe, expect, it } from 'vitest';
import { bonusAt, distance, freqPoints, HALF_DISTANCE, rankJump, STRENGTH, tierOf, type Anchor, type Cand } from './jumpRank';

const cand = (dir: string, freq: number | null, names: string[] = [dir.split('/').at(-1) ?? ''], place = 'local'): Cand => ({ place, dir, names, freq });
const order = (cands: Cand[], words: string[], anchors: Anchor[] = []): string[] => rankJump(cands, (c) => c, words, anchors).map((c) => c.dir);
const at = (dir: string, strength: number): Anchor => ({ place: 'local', dir, strength });

describe('距離', () => {
  it('上がる段数 + 下がる段数（兄弟・子孫・祖先を含む）', () => {
    expect(distance('a/b', 'a/b')).toBe(0);
    expect(distance('a/b', 'a/b/c/d')).toBe(2);
    expect(distance('a/b/c/d', 'a/b')).toBe(2);
    expect(distance('a/b/c', 'a/b/x')).toBe(2);
    expect(distance('a/b', 'x/y')).toBe(4);
    expect(distance('', 'a/b')).toBe(2);
    expect(distance('C:/Users/me', 'C:/Program Files/Git')).toBe(4);
    // 区切りは / も \ も、先頭・末尾の区切りは無視
    expect(distance('/a/b/', 'a\\b\\c')).toBe(1);
  });
});

describe('点数', () => {
  it('加点は、距離が半減距離だけ増えるごとに半分になる', () => {
    expect(bonusAt(8, 0)).toBe(8);
    expect(bonusAt(8, HALF_DISTANCE)).toBeCloseTo(4);
    expect(bonusAt(8, HALF_DISTANCE * 2)).toBeCloseTo(2);
  });

  it('頻度の点数は、2 倍で 1 点。開いたことが無ければ 0 点', () => {
    expect(freqPoints(null)).toBe(0);
    expect(freqPoints(0)).toBe(0);
    expect(freqPoints(3)).toBeCloseTo(2);
    expect(freqPoints(7) - freqPoints(3)).toBeCloseTo(1, 0);
  });
});

describe('段', () => {
  it('開いたことがある: 先頭一致 1・名前に一致 2・パスだけ 5。開いたことが無い: 3・4・6', () => {
    expect(tierOf(cand('x/music', 5), ['mu'])).toBe(1);
    expect(tierOf(cand('x/my-music', 5), ['mu'])).toBe(2);
    expect(tierOf(cand('mu/other', 5), ['mu'])).toBe(5);
    expect(tierOf(cand('x/music', null), ['mu'])).toBe(3);
    expect(tierOf(cand('x/my-music', null), ['mu'])).toBe(4);
    expect(tierOf(cand('mu/other', null), ['mu'])).toBe(6);
  });

  it('語が空なら、開いたことがあるもの 1・無いもの 3', () => {
    expect(tierOf(cand('a', 1), [])).toBe(1);
    expect(tierOf(cand('a', null), [])).toBe(3);
  });

  it('先頭一致は最初の語、部分一致は全部の語。名前は、どれか 1 つが当たればよい（大文字小文字は区別しない）', () => {
    expect(tierOf(cand('x/Photo Albums', null), ['photo', 'alb'])).toBe(3);
    expect(tierOf(cand('x/Albums of Photo', null), ['photo', 'alb'])).toBe(4);
    expect(tierOf(cand('x/Albums', null), ['photo', 'alb'])).toBe(6);
    // ブックマークの表示名でも判定する
    expect(tierOf(cand('x/misc', null, ['Work', 'misc']), ['wo'])).toBe(3);
  });
});

describe('並び', () => {
  it('開いたことのあるフォルダ同士は、先頭一致が先（開いた回数に関わらず）', () => {
    const list = [cand('x/documents', 500), cand('x/music', 1)];
    expect(order(list, ['m'])).toEqual(['x/music', 'x/documents']);
  });

  it('music を開いたことが無く documents だけ開いたことがあれば、documents が先（開いたことがあるほうが、先頭一致の無い段でも先になる場合）', () => {
    // 語が `m`: documents は名前に部分一致（段 2）、music は未訪問で先頭一致（段 3）
    expect(order([cand('x/music', null), cand('x/documents', 1)], ['m'])).toEqual(['x/documents', 'x/music']);
  });

  it('段の順: 1 → 2 → 3 → 4 → 5 → 6', () => {
    const list = [
      cand('mu/path-only', null), // 6
      cand('mu/path-only2', 9), // 5
      cand('x/my-mu', null), // 4
      cand('x/mu-new', null), // 3
      cand('x/my-mu2', 1), // 2
      cand('x/mu-old', 1), // 1
    ];
    expect(order(list, ['mu'])).toEqual(['x/mu-old', 'x/my-mu2', 'x/mu-new', 'x/my-mu', 'mu/path-only2', 'mu/path-only']);
  });

  it('同じ段の中は、点数の高い順。同点は渡された順', () => {
    expect(order([cand('a/x', 1), cand('a/y', 100), cand('a/z', 1)], [])).toEqual(['a/y', 'a/x', 'a/z']);
  });

  it('開いたことが無いフォルダ同士は、基準点からの距離で決まる（近いほど先）', () => {
    const anchors = [at('work/app/src', STRENGTH.here)];
    const list = [cand('opt/tools/app', null), cand('work/app/app', null), cand('work/other/app', null)];
    expect(order(list, ['app'], anchors)).toEqual(['work/app/app', 'work/other/app', 'opt/tools/app']);
  });

  it('基準点は、いちばん効くものが使われる（強さ × 距離の減り方）', () => {
    // a: 強さ 8 の基準点から距離 6（2）、b: 強さ 3 の基準点から距離 1（約 2.4）→ b が先
    const anchors = [at('far/here', 8), at('home', 3)];
    const list = [cand('far/here/1/2/3/4/5/6/a', null), cand('home/b', null)];
    expect(order(list, [], anchors).map((d) => d.at(-1))).toEqual(['b', 'a']);
  });

  it('頻度が数倍なら、近さが勝つ。十数倍以上違えば、頻度が勝つ', () => {
    const anchors = [at('home/me/work/app/src', STRENGTH.here), at('home/me', STRENGTH.home)];
    const near = (freq: number): Cand => cand('home/me/work/app/test', freq);
    const frequent = (freq: number): Cand => cand('home/me/music/rock', freq);
    // 近い側 8、遠い側 30（頻度は約 4 倍）→ 近さの加点が上回るので、近い側が先
    expect(order([frequent(30), near(8)], [], anchors)[0]).toBe('home/me/work/app/test');
    // 遠い側 100（約 12 倍）→ ここからは逆転しない
    expect(order([frequent(100), near(8)], [], anchors)[0]).toBe('home/me/music/rock');
    // 近い側 8、遠い側 400 → 頻度が先
    expect(order([near(8), frequent(400)], [], anchors)[0]).toBe('home/me/music/rock');
  });

  it('基準点は、同じ置き場所のものだけ使う。基準点が無い置き場所は、根からの距離（浅いほど先）', () => {
    const anchors = [at('x/y', STRENGTH.here)];
    const list = [cand('x/y/deep', null, ['deep'], 'nas'), cand('top', null, ['top'], 'nas'), cand('a/b/c/d', null, ['d'], 'nas')];
    expect(order(list, [], anchors)).toEqual(['top', 'x/y/deep', 'a/b/c/d']);
  });
});
