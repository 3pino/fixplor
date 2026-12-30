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

import { setExplorerOsDragItems } from '@3pino/explorer-kit';
import PlacesNav, { type NavEntry } from './PlacesNav.svelte';

let instance: ReturnType<typeof mount> | undefined;
let target: HTMLElement | undefined;

afterEach(async () => {
  if (instance) await unmount(instance);
  target?.remove();
  instance = undefined;
  target = undefined;
});

describe('PlacesNav（他のアプリへ渡せるドラッグを落とす）', () => {
  it('ブックマークへ移せて、フォルダはブックマークに足せる', () => {
    platform.android = false;
    const onmoveinto = vi.fn();
    const ondropdirs = vi.fn();
    const bookmarks: NavEntry[] = [{ key: 'b1', label: 'ドキュメント', current: false, open: () => {}, openTab: () => {}, remove: () => {} }];
    target = document.createElement('div');
    // 左の欄の外側（本体では App が付ける）。この上にフォルダが来ると、追加の欄が出る
    target.className = 'places';
    document.body.append(target);
    instance = mount(PlacesNav, { target, props: { bookmarks, drives: [], canWindow: false, canAddBookmark: true, onaddbookmark: () => {}, onaddnetwork: () => {}, ondropdirs, onmovebookmark: () => {}, onmoveinto } });
    flushSync();
    /** OS のドラッグは、アプリの中では Files */
    const fire = (el: Element, type: string): { dropEffect: string; prevented: boolean } => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true });
      const dataTransfer = { types: ['Files'], getData: () => '', dropEffect: '' };
      Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer });
      el.dispatchEvent(ev);
      flushSync();
      return { dropEffect: dataTransfer.dropEffect, prevented: ev.defaultPrevented };
    };
    const row = target.querySelector('.places-list .place-row')!;
    setExplorerOsDragItems([{ path: 'docs', kind: 'dir' }]);
    try {
      // 渡すドラッグはコピーだけを許すので、移動のときも copy と答える
      expect(fire(row, 'dragover')).toEqual({ dropEffect: 'copy', prevented: true });
      // 行の上の dragover はウィンドウへ届かないので、欄の余白の上へ動かして追加の欄を出す
      fire(target.querySelector('.places-section')!, 'dragover');
      const slot = target.querySelector('.places-add-slot')!;
      expect(fire(slot, 'dragover').prevented).toBe(true);
      fire(slot, 'drop');
      expect(ondropdirs).toHaveBeenCalledWith(['docs']);
      fire(row, 'drop');
      expect(onmoveinto).toHaveBeenCalledWith('b1', 'move');
    } finally {
      setExplorerOsDragItems(null);
      platform.android = true;
    }
    expect(fire(row, 'dragover').prevented).toBe(false);
  });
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
