import { describe, expect, it } from 'vitest';
import { applyMenuLayout, ENTRY_DEFAULT_HIDDEN, ENTRY_MENU_ITEMS, entryLayout, HEADER_DEFAULT_HIDDEN, HEADER_ITEMS, headerLayout, headerShown, menuOrder, parseMenuLayouts, reorderMenu, setMenuHidden, setShowMode, showModeOf, SPACE_MENU_ITEMS } from './menuLayout';

const D = ['a', 'b', 'c', 'd'];

describe('右クリックのメニューの並びと表示', () => {
  it('何も決めていなければ、既定の順で全部出す', () => {
    expect(applyMenuLayout(D)).toEqual(D);
    expect(applyMenuLayout(D, {})).toEqual(D);
  });
  it('決めた順が先で、ない項目は既定の順で後ろに続く。知らない ID は捨てる。出さないものは除く', () => {
    expect(menuOrder(D, { order: ['c', 'zzz', 'a', 'c'] })).toEqual(['c', 'a', 'b', 'd']);
    expect(applyMenuLayout(D, { order: ['c', 'a'], hidden: ['b'] })).toEqual(['c', 'a', 'd']);
    expect(applyMenuLayout(D, { hidden: D })).toEqual([]);
  });
  it('動かす: 動かしたあとの位置へ。出す・出さないは、並びと別に保存する', () => {
    expect(menuOrder(D, reorderMenu(D, undefined, 'a', 2))).toEqual(['b', 'c', 'a', 'd']);
    expect(menuOrder(D, reorderMenu(D, undefined, 'd', 0))).toEqual(['d', 'a', 'b', 'c']);
    expect(menuOrder(D, reorderMenu(D, undefined, 'a', 99))).toEqual(['b', 'c', 'd', 'a']);
    const l = setMenuHidden(reorderMenu(D, undefined, 'a', 2), 'b', true);
    expect(l.hidden).toEqual(['b']);
    expect(applyMenuLayout(D, l)).toEqual(['c', 'a', 'd']);
    expect(setMenuHidden(l, 'b', false).hidden).toEqual([]);
  });
  it('保存した文字を読む。壊れていれば空', () => {
    expect(parseMenuLayouts(null)).toEqual({});
    expect(parseMenuLayouts('{ broken')).toEqual({});
    expect(parseMenuLayouts('{"entry":{"order":["x",1],"hidden":["y"]},"space":5}')).toEqual({ entry: { order: ['x'], hidden: ['y'] }, space: undefined });
  });
  it('項目の ID に重なりが無い', () => {
    for (const list of [ENTRY_MENU_ITEMS, SPACE_MENU_ITEMS, HEADER_ITEMS]) expect(new Set(list.map((i) => i.id)).size).toBe(list.length);
  });
  it('項目の右クリック既定は zip 圧縮・7z 圧縮を隠し、圧縮… のみ出す', () => {
    const ids = ENTRY_MENU_ITEMS.map((i) => i.id);
    const shown = applyMenuLayout(ids, entryLayout());
    expect(ENTRY_DEFAULT_HIDDEN).toEqual(['compressZip', 'compress7z']);
    expect(shown).toContain('compress');
    expect(shown).not.toContain('compressZip');
    expect(shown).not.toContain('compress7z');
  });
});

describe('上端の行の部品の並びと表示', () => {
  const ids = HEADER_ITEMS.map((i) => i.id);
  it('決めていなければ、既定の部品だけ出す（隠しファイル・新しいファイル・新しいフォルダは、足したいときだけ）', () => {
    const shown = applyMenuLayout(ids, headerLayout());
    expect(shown).toEqual(ids.filter((id) => !HEADER_DEFAULT_HIDDEN.includes(id)));
    expect(shown.slice(0, 5)).toEqual(['back', 'forward', 'up', 'reload', 'path']);
    expect(HEADER_DEFAULT_HIDDEN.every((id) => ids.includes(id))).toBe(true);
  });
  it('決めたら、その決めたとおり（出す・出さないは、既定に引きずられない）。並べ替えもできる', () => {
    const layout = { order: ['path', 'back'], hidden: ['copy'] };
    expect(applyMenuLayout(ids, headerLayout(layout)).slice(0, 3)).toEqual(['path', 'back', 'forward']);
    expect(applyMenuLayout(ids, headerLayout(layout))).toContain('newFile');
    expect(applyMenuLayout(ids, headerLayout(layout))).not.toContain('copy');
  });
  it('保存した文字から、header も読む', () => {
    expect(parseMenuLayouts('{"header":{"order":["path"],"hidden":["cut"]}}').header).toEqual({ order: ['path'], hidden: ['cut'] });
    expect(parseMenuLayouts('{"header":{"order":[],"hidden":[],"when":{"copy":"selected","up":"normal","x":"zzz"}}}').header).toEqual({ order: [], hidden: [], when: { copy: 'selected', up: 'normal' } });
  });
});

describe('上端の行の出し分け（選んでいるとき・いないとき）', () => {
  const ids = HEADER_ITEMS.map((i) => i.id);
  it('タッチの画面の既定: 選んでいないときは移動とパス、選んでいるときは選んだ項目の操作。それ以外はいつも', () => {
    const touch = headerLayout(undefined, true);
    expect(headerShown(ids, touch, false)).toEqual(['back', 'forward', 'up', 'reload', 'path', 'search', 'sort']);
    expect(headerShown(ids, touch, true)).toEqual(['selectAll', 'copy', 'cut', 'paste', 'delete', 'search']);
    // デスクトップの既定は、いつも同じ
    expect(headerShown(ids, headerLayout(), true)).toEqual(headerShown(ids, headerLayout(), false));
  });
  it('出し方を変える。非表示は hidden、通常時・選択時は when、表示はどちらからも外す', () => {
    let l = setShowMode(undefined, 'copy', 'selected');
    expect(showModeOf(l, 'copy')).toBe('selected');
    l = setShowMode(l, 'copy', 'hidden');
    expect(showModeOf(l, 'copy')).toBe('hidden');
    expect(l.when).toBeUndefined();
    l = setShowMode(l, 'copy', 'always');
    expect(showModeOf(l, 'copy')).toBe('always');
    expect(l.hidden).not.toContain('copy');
    // 並べ替えても、出し方は残る
    l = reorderMenu(ids, setShowMode(l, 'up', 'normal'), 'up', 0);
    expect(l.when).toEqual({ up: 'normal' });
  });
});
