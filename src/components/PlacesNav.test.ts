// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

const platform = vi.hoisted(() => ({ android: true }));
vi.mock('@3pino/app-kit-web/core/platform', async (orig) => {
  const actual = await orig<typeof import('@3pino/app-kit-web/core/platform')>();
  return {
    ...actual,
    isAndroid: () => platform.android,
  };
});

import PlacesNav, { type NavEntry } from './PlacesNav.svelte';

let instance: ReturnType<typeof mount> | undefined;
let target: HTMLElement | undefined;

afterEach(async () => {
  if (instance) await unmount(instance);
  target?.remove();
  instance = undefined;
  target = undefined;
});

describe('PlacesNav (Android 並び替え)', () => {
  it('並び替えモードでポインタードラッグしても行が非表示にならず、離すと並び替える', () => {
    const onmovebookmark = vi.fn();
    const bookmarks: NavEntry[] = [
      { key: 'b1', label: 'ドキュメント', current: false, open: () => {}, openTab: () => {}, remove: () => {} },
      { key: 'b2', label: 'ダウンロード', current: false, open: () => {}, openTab: () => {}, remove: () => {} },
    ];
    target = document.createElement('div');
    document.body.append(target);
    instance = mount(PlacesNav, {
      target,
      props: {
        bookmarks,
        drives: [],
        canWindow: false,
        canAddBookmark: true,
        onaddbookmark: () => {},
        onaddnetwork: () => {},
        ondropdirs: () => {},
        onmovebookmark,
        onmoveinto: () => {},
      },
    });
    flushSync();

    // 並び替えモードに入る
    target.querySelector<HTMLButtonElement>('.places-sort')!.click();
    flushSync();

    const rows = [...target.querySelectorAll<HTMLElement>('.places-list .place-row')];
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute('draggable')).toBe('false');
    // 行の高さモック (offsetHeight > 0 にすると slotAt が座標で判定する。ここでは fallback=2行目へ)
    Object.defineProperty(rows[0], 'offsetTop', { value: 0 });
    Object.defineProperty(rows[0], 'offsetHeight', { value: 32 });
    Object.defineProperty(rows[1], 'offsetTop', { value: 32 });
    Object.defineProperty(rows[1], 'offsetHeight', { value: 32 });

    rows[0].dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, button: 0, clientY: 16, bubbles: true }));
    flushSync();
    rows[0].dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientY: 50, bubbles: true }));
    flushSync();

    // 重要: Android の HTML5 drag hiding (`place-row-dragging`) は付かず、視覚的ドラッグクラスだけが付く
    expect(rows[0].classList.contains('place-row-dragging')).toBe(false);
    expect(rows[0].classList.contains('place-row-touch-drag')).toBe(true);

    rows[0].dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientY: 50, bubbles: true }));
    flushSync();

    expect(onmovebookmark).toHaveBeenCalledWith('b1', 1);
  });
});
