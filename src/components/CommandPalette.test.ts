// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import CommandPalette, { type PaletteAction } from './CommandPalette.svelte';

let instance: ReturnType<typeof mount> | undefined;
let target: HTMLElement | undefined;

afterEach(async () => {
  if (instance) await unmount(instance);
  target?.remove();
  instance = undefined;
  target = undefined;
});

describe('CommandPalette', () => {
  it('絞り込みと Enter キーで該当コマンドを実行して閉じる', async () => {
    const runFirst = vi.fn();
    const runSecond = vi.fn();
    const onclose = vi.fn();
    const actions: PaletteAction[] = [
      { id: 'tab.new', name: '新しいタブ', group: 'タブ', keys: ['Ctrl+T'], run: runFirst },
      { id: 'view.reload', name: '再読み込み', group: '表示', keys: ['F5'], run: runSecond },
    ];
    target = document.createElement('div');
    document.body.append(target);
    instance = mount(CommandPalette, { target, props: { actions, onclose } });
    flushSync();

    const input = target.querySelector<HTMLInputElement>('input[aria-label="コマンドパレット"]')!;
    input.value = '再読み込み';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    expect(target.textContent).toContain('再読み込み');
    expect(target.textContent).not.toContain('新しいタブ');

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(runSecond).toHaveBeenCalledTimes(1);
    expect(runFirst).not.toHaveBeenCalled();
  });
});
