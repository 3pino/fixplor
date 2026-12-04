// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import BookmarkSearch from './BookmarkSearch.svelte';
import type { NavEntry } from './PlacesNav.svelte';

let app: ReturnType<typeof mount> | undefined;
const scrolled = vi.fn();

const entries = (n: number): NavEntry[] =>
  Array.from({ length: n }, (_, i) => ({ key: `k${i}`, label: `folder${i}`, current: false, open: () => {}, openTab: () => {} }));

const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

beforeEach(() => {
  document.body.innerHTML = '';
  // jsdom には scrollIntoView が無い
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled(this.textContent?.trim());
  };
});
afterEach(() => {
  if (app) void unmount(app);
  app = undefined;
  scrolled.mockClear();
});

describe('候補の一覧', () => {
  it('↑↓で選んだ候補が見える位置まで、一覧をスクロールする', async () => {
    app = mount(BookmarkSearch, { target: document.body, props: { entries: entries(30), canWindow: false, onclose: () => {} } });
    await settle();
    scrolled.mockClear();
    const input = document.querySelector<HTMLInputElement>('input')!;
    for (let i = 0; i < 3; i++) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await settle();
    expect(scrolled).toHaveBeenLastCalledWith('folder3');
    // 先頭から ↑ で末尾へ回ったときも、末尾が見える
    for (let i = 0; i < 3; i++) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    await settle();
    expect(scrolled).toHaveBeenLastCalledWith('folder29');
  });
});
