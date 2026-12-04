// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import PreviewPane from './PreviewPane.svelte';
import type { Entry } from './types';
import { entry, explorer, h, resetUi } from './test-support/screen.svelte';

let instance: ReturnType<typeof mount> | undefined;
let target: HTMLElement | undefined;

afterEach(async () => {
  if (instance) await unmount(instance);
  target?.remove();
  instance = undefined;
  target = undefined;
  h.linkTarget.mockReset();
  h.linkTarget.mockImplementation(async () => null);
  h.current = null;
  resetUi();
});

async function show(e: Entry): Promise<HTMLElement> {
  target = document.createElement('div');
  document.body.append(target);
  instance = mount(PreviewPane, { target, props: { explorer, entry: e } });
  flushSync();
  await new Promise((r) => setTimeout(r, 0));
  flushSync();
  return target;
}

describe('プレビュー: フォルダへのショートカット', () => {
  it('開いた先のパスと、そのフォルダの中身を見せる。名前に .lnk は出さない', async () => {
    h.current = [entry('child.txt')];
    h.linkTarget.mockImplementation(async () => 'work/proj');
    const el = await show({ ...entry('proj.lnk'), iconKind: 'dir', shortcut: true });
    await vi.waitFor(() => expect(el.querySelector('.preview-path')?.textContent).toBe('/work/proj'));
    expect(el.querySelector('.preview-title')?.textContent).toBe('proj');
    expect(el.querySelector('.preview-meta')?.textContent).toBe('フォルダ');
    await vi.waitFor(() => expect(el.querySelector('.preview-name')?.textContent).toBe('child.txt'));
    expect(h.linkTarget).toHaveBeenCalledWith('proj.lnk');
  });

  it('リンク先が解けないときは、パスを出さない', async () => {
    const el = await show({ ...entry('gone.lnk'), iconKind: 'dir', shortcut: true });
    expect(el.querySelector('.preview-path')).toBeNull();
    expect(el.querySelector('.preview-list')).toBeNull();
  });
});
