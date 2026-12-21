// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import ParentView from './ParentView.svelte';
import { setExplorerDragItems, EXPLORER_DRAG_TYPE } from './ops';
import { explorer, fileExplorer, resetUi } from './test-support/screen.svelte';

let instance: ReturnType<typeof mount> | undefined;
let target: HTMLElement | undefined;

afterEach(async () => {
  if (instance) await unmount(instance);
  target?.remove();
  instance = undefined;
  target = undefined;
  explorer.dropDragged = null;
  setExplorerDragItems(null);
  fileExplorer.open('');
  resetUi();
});

async function show(): Promise<HTMLElement> {
  // 親フォルダは、いま開いているフォルダ docs の親（いちばん上）
  fileExplorer.open('docs');
  target = document.createElement('div');
  document.body.append(target);
  instance = mount(ParentView, { target, props: { explorer } });
  flushSync();
  await vi.waitFor(() => expect(target!.querySelectorAll('.mini-row').length).toBe(3));
  return target;
}

const dragEvent = (type: string, ctrlKey = false, types: string[] = [EXPLORER_DRAG_TYPE]): DragEvent => {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as DragEvent & { dataTransfer: unknown };
  Object.defineProperty(ev, 'ctrlKey', { value: ctrlKey });
  Object.defineProperty(ev, 'dataTransfer', { value: { types, dropEffect: 'none' } });
  return ev;
};
const itemOf = (el: HTMLElement, name: string): HTMLElement => [...el.querySelectorAll<HTMLElement>('.mini-item')].find((li) => li.textContent?.trim() === name)!;

describe('親フォルダのビューへのドラッグ', () => {
  it('一覧から運んだ項目を、フォルダの行へ落とすと、そのフォルダへ移す。Ctrl ならコピー', async () => {
    const el = await show();
    const dropped = vi.fn(async () => {});
    explorer.dropDragged = dropped;
    setExplorerDragItems([{ path: 'docs/in.txt', kind: 'file' }]);
    const row = itemOf(el, 'a.txt');
    // ファイルの行は、親フォルダそのものへ
    row.dispatchEvent(dragEvent('dragover'));
    row.dispatchEvent(dragEvent('drop'));
    expect(dropped).toHaveBeenLastCalledWith('', 'move');
    setExplorerDragItems([{ path: 'a.txt', kind: 'file' }]);
    const docs = itemOf(el, 'docs');
    // いま開いているフォルダ（docs）の行には落とせない
    docs.dispatchEvent(dragEvent('drop'));
    expect(dropped).toHaveBeenCalledTimes(1);
    // すでに親フォルダにある項目は、親フォルダへは落とせない
    const overSame = dragEvent('dragover');
    el.querySelector('.parent-view .mini-list')!.dispatchEvent(overSame);
    expect(overSame.defaultPrevented).toBe(false);
    el.querySelector('.parent-view .mini-list')!.dispatchEvent(dragEvent('drop'));
    expect(dropped).toHaveBeenCalledTimes(1);
  });

  it('行の無いところは、親フォルダそのもの。Ctrl でコピー', async () => {
    const el = await show();
    const dropped = vi.fn(async () => {});
    explorer.dropDragged = dropped;
    setExplorerDragItems([{ path: 'docs/in.txt', kind: 'file' }]);
    el.querySelector('.parent-view .mini-list')!.dispatchEvent(dragEvent('dragover', true));
    el.querySelector('.parent-view .mini-list')!.dispatchEvent(dragEvent('drop', true));
    expect(dropped).toHaveBeenLastCalledWith('', 'copy');
  });

  it('ドラッグが一覧のものでなければ、何もしない', async () => {
    const el = await show();
    const dropped = vi.fn(async () => {});
    explorer.dropDragged = dropped;
    el.querySelector('.parent-view .mini-list')!.dispatchEvent(dragEvent('drop', false, ['Files']));
    expect(dropped).not.toHaveBeenCalled();
  });
});
