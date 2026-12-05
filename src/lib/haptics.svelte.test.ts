// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { vibrate } from '@3pino/ui-kit-web/haptics';
import { menuHaptic } from './haptics.svelte';
import { settings } from './settings.svelte';

afterEach(() => {
  settings.haptics = true;
});

describe('長押しのメニューの振動', () => {
  it('設定がオンなら振動し、オフなら振動しない（共通部品の振動も同じ設定に従う）', () => {
    const fn = vi.fn();
    Object.defineProperty(navigator, 'vibrate', { value: fn, configurable: true });
    menuHaptic();
    expect(fn).toHaveBeenCalledTimes(1);
    settings.haptics = false;
    menuHaptic();
    vibrate(30);
    expect(fn).toHaveBeenCalledTimes(1);
    settings.haptics = true;
    vibrate(30);
    expect(fn).toHaveBeenLastCalledWith(30);
    expect(localStorage.getItem('fixplor.haptics')).toBe('1');
  });
});
