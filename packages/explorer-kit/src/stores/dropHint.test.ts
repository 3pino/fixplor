// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { clampTouchHintPos, dropHint } from './dropHint.svelte';

const at = { clientX: 1, clientY: 2 };
const key = (type: 'keydown' | 'keyup', k = 'Control'): KeyboardEvent => new KeyboardEvent(type, { key: k });

describe('ドラッグ中の一言', () => {
  it('移動の一言は、Ctrl の押し・離しに、次の dragover を待たずに合わせる', () => {
    dropHint.showMove({ ...at, ctrlKey: true }, 'docs');
    expect(dropHint.text).toBe('docs にコピー');
    dropHint.key(key('keyup'));
    expect(dropHint.text).toBe('docs へ移動');
    dropHint.key(key('keydown', 'Shift'));
    expect(dropHint.text).toBe('docs へ移動');
    dropHint.key(key('keydown'));
    expect(dropHint.text).toBe('docs にコピー');
    dropHint.hide();
    expect(dropHint.text).toBe('');
  });

  it('落としたときは、最後の dragover のあとにキーで変えていれば、その状態。そうでなければ、落とした出来事の Ctrl', () => {
    dropHint.showMove({ ...at, ctrlKey: true }, 'docs');
    expect(dropHint.copyOnDrop({ ctrlKey: true })).toBe(true);
    dropHint.key(key('keyup'));
    expect(dropHint.copyOnDrop({ ctrlKey: true })).toBe(false);
    dropHint.showMove({ ...at, ctrlKey: false }, 'docs');
    expect(dropHint.copyOnDrop({ ctrlKey: true })).toBe(true);
    dropHint.hide();
  });

  it('決まった一言は、Ctrl で変わらない', () => {
    dropHint.show(at, 'ブックマークに追加');
    dropHint.key(key('keydown'));
    expect(dropHint.text).toBe('ブックマークに追加');
    expect(dropHint.touch).toBe(false);
    dropHint.hide();
  });

  it('タッチのときは指の上に出し、画面の端で切れない位置に収める', () => {
    dropHint.showMove({ clientX: 100, clientY: 200, ctrlKey: false }, 'docs', true);
    expect(dropHint.touch).toBe(true);
    dropHint.hide();
    expect(dropHint.touch).toBe(false);

    // 通常位置: 指の上・中央揃え
    expect(clampTouchHintPos(200, 300, 120, 32, 400, 800)).toEqual({ left: 140, top: 220 });
    // 左端
    expect(clampTouchHintPos(10, 300, 120, 32, 400, 800)).toEqual({ left: 8, top: 220 });
    // 右端
    expect(clampTouchHintPos(395, 300, 120, 32, 400, 800)).toEqual({ left: 272, top: 220 });
    // 上端
    expect(clampTouchHintPos(200, 20, 120, 32, 400, 800)).toEqual({ left: 140, top: 8 });
  });
});
