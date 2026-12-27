import { describe, expect, it } from 'vitest';
import { MAX_SAVED_HISTORY, cycleIndex, indexAfterClose, moveItem, newerTabs, parseSavedTabs, serializeTabs, tabLabel, windowScreen } from './tabs';

const all = (): boolean => true;

describe('タブの保存・復元', () => {
  it('保存して読むと、同じ（置き場所・フォルダ・見ているタブ）', () => {
    const s = { tabs: [{ place: 'local', dir: '/home/me' }, { place: 'p1', dir: 'docs/a' }], active: 1 };
    expect(parseSavedTabs(serializeTabs(s), all)).toEqual(s);
  });

  it('壊れた値・形の違う値は null（1 つのタブで始める）', () => {
    for (const raw of [null, '', '{', 'null', '5', '{}', '{"tabs":"x"}', '{"tabs":[]}', '{"tabs":[1,null,"x"]}', '{"tabs":[{"place":1,"dir":"x"}]}']) {
      expect(parseSavedTabs(raw, all), String(raw)).toBeNull();
    }
  });

  it('外した置き場所のタブは捨てる。見ていたタブが捨てられたら、先頭を見る。見ていたタブの位置は詰める', () => {
    const raw = serializeTabs({ tabs: [{ place: 'gone', dir: '' }, { place: 'local', dir: 'a' }, { place: 'p1', dir: 'b' }], active: 2 });
    expect(parseSavedTabs(raw, (p) => p !== 'gone')).toEqual({ tabs: [{ place: 'local', dir: 'a' }, { place: 'p1', dir: 'b' }], active: 1 });
    const lost = serializeTabs({ tabs: [{ place: 'gone', dir: '' }, { place: 'local', dir: 'a' }], active: 0 });
    expect(parseSavedTabs(lost, (p) => p !== 'gone')).toEqual({ tabs: [{ place: 'local', dir: 'a' }], active: 0 });
    expect(parseSavedTabs(serializeTabs({ tabs: [{ place: 'gone', dir: '' }], active: 0 }), (p) => p !== 'gone')).toBeNull();
  });

  it('見ているタブの位置が範囲の外なら、先頭', () => {
    expect(parseSavedTabs('{"tabs":[{"place":"local","dir":""}],"active":9}', all)!.active).toBe(0);
  });

  it('タブの数は制限しない（1000 個も、見ているタブも、そのまま戻る）', () => {
    const many = { tabs: Array.from({ length: 1000 }, (_, i) => ({ place: 'local', dir: String(i) })), active: 999 };
    expect(parseSavedTabs(serializeTabs(many), all)).toEqual(many);
  });

  it('戻る・進むの履歴も保存して読む。無いときは欄を置かない。上限を超えた分は古い方を捨てる。壊れた履歴は無いものとする', () => {
    const s = { tabs: [{ place: 'local', dir: 'a/b/c', back: ['', 'a', 'a/b'], forward: ['a/b/c/d'] }, { place: 'p1', dir: '' }], active: 0 };
    expect(parseSavedTabs(serializeTabs(s), all)).toEqual(s);
    expect(serializeTabs({ tabs: [{ place: 'local', dir: 'a', back: [], forward: [] }], active: 0 })).not.toContain('back');
    const long = Array.from({ length: MAX_SAVED_HISTORY + 10 }, (_, i) => String(i));
    const got = parseSavedTabs(serializeTabs({ tabs: [{ place: 'local', dir: 'x', back: long }], active: 0 }), all)!.tabs[0].back!;
    expect(got).toHaveLength(MAX_SAVED_HISTORY);
    expect(got.at(-1)).toBe(String(MAX_SAVED_HISTORY + 9));
    const broken = parseSavedTabs('{"tabs":[{"place":"local","dir":"a","back":[1,2],"forward":"x"}]}', all)!.tabs[0];
    expect(broken).toEqual({ place: 'local', dir: 'a' });
  });

  it('余計な欄は保存しない', () => {
    const s = serializeTabs({ tabs: [{ place: 'local', dir: 'a', extra: 1 } as never], active: 0 });
    expect(s).not.toContain('extra');
  });
});

describe('更新の前に保存したタブ', () => {
  const tabs = { tabs: [{ place: 'local', dir: 'a' }], active: 0 };

  it('ふだんの保存より新しいときだけ使う。更新を取り消して使い続けた後は、ふだんの保存', () => {
    const [older, newer] = [serializeTabs(tabs, 1), serializeTabs(tabs, 2)];
    expect(newerTabs(older, newer)).toBe(newer);
    expect(newerTabs(newer, older)).toBe(newer);
    expect(newerTabs(null, older)).toBe(older);
    expect(newerTabs(serializeTabs(tabs), older)).toBe(older);
    expect(newerTabs(older, null)).toBe(older);
    expect(parseSavedTabs(newer, all)).toEqual(tabs);
  });

  it('形の違う値は使わない', () => {
    expect(windowScreen({ detached: true, tabs: 'x' })).toEqual({ detached: true, tabs: 'x' });
    for (const v of [null, 'x', {}, { detached: 1, tabs: 'x' }, { detached: false, tabs: [] }]) expect(windowScreen(v)).toBeNull();
  });
});

describe('並べ替え・選び方・名前', () => {
  it('moveItem: 動かす。範囲の外・同じ位置は何もしない。元の配列は変えない', () => {
    const l = ['a', 'b', 'c', 'd'];
    expect(moveItem(l, 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveItem(l, 3, 0)).toEqual(['d', 'a', 'b', 'c']);
    expect(moveItem(l, 1, 1)).toEqual(l);
    expect(moveItem(l, -1, 2)).toEqual(l);
    expect(moveItem(l, 1, 9)).toEqual(l);
    expect(l).toEqual(['a', 'b', 'c', 'd']);
  });

  it('indexAfterClose: 見ているタブを閉じたら右隣（なければ左）。手前を閉じたら 1 つ詰める。後ろを閉じたら同じ', () => {
    // 4 つのうち
    expect(indexAfterClose(1, 4, 1)).toBe(1); // 真ん中を閉じる → 右隣（閉じたあとの 1）
    expect(indexAfterClose(3, 4, 3)).toBe(2); // 右端を閉じる → 左
    expect(indexAfterClose(0, 4, 2)).toBe(1); // 手前を閉じる → 見ているタブは 1 つ左へ
    expect(indexAfterClose(3, 4, 1)).toBe(1); // 後ろを閉じる → そのまま
    expect(indexAfterClose(0, 2, 0)).toBe(0);
  });

  it('cycleIndex: 端でつながる', () => {
    expect(cycleIndex(0, 3, 1)).toBe(1);
    expect(cycleIndex(2, 3, 1)).toBe(0);
    expect(cycleIndex(0, 3, -1)).toBe(2);
    expect(cycleIndex(0, 1, 1)).toBe(0);
  });

  it('tabLabel: フォルダの名前。いちばん上は置き場所の名前', () => {
    expect(tabLabel('自宅', '')).toBe('自宅');
    expect(tabLabel('自宅', 'docs')).toBe('docs');
    expect(tabLabel('コンピュータ', '/home/me/写真')).toBe('写真');
    // ネットワーク共有の根は、共有名だけ
    expect(tabLabel('PC', '\\\\100.1.2.3\\share01')).toBe('share01');
    expect(tabLabel('PC', '\\\\100.1.2.3\\share01/docs')).toBe('docs');
    expect(tabLabel('PC', '/')).toBe('PC');
  });
});
