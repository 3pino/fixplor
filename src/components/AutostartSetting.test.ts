// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import AutostartSetting from './AutostartSetting.svelte';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

let app: ReturnType<typeof mount> | undefined;
const notify = vi.fn();
const toggle = () => document.querySelector<HTMLButtonElement>('button[role="switch"]');

beforeEach(() => {
  invoke.mockReset();
  notify.mockClear();
});
afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  document.body.innerHTML = '';
});

async function show(on: boolean): Promise<void> {
  invoke.mockResolvedValueOnce(on);
  app = mount(AutostartSetting, { target: document.body, props: { notify } });
  await vi.waitFor(() => {
    flushSync();
    expect(toggle()?.getAttribute('aria-checked')).toBe(String(on));
  });
}

it('OS の登録状態を読み、スイッチを切り替えるとその場で登録する', async () => {
  await show(false);
  invoke.mockResolvedValueOnce(undefined);
  toggle()!.click();
  expect(invoke.mock.calls).toEqual([['autostart_enabled'], ['set_autostart', { enabled: true }]]);
  await vi.waitFor(() => {
    flushSync();
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
    expect(toggle()?.disabled).toBe(false);
  });
});

it('登録を外せなかったときは元の表示に戻す', async () => {
  await show(true);
  invoke.mockRejectedValueOnce(new Error('failed'));
  toggle()!.click();
  await vi.waitFor(() => {
    flushSync();
    expect(notify).toHaveBeenCalledWith('自動起動を変更できませんでした', 'error');
    expect(toggle()?.getAttribute('aria-checked')).toBe('true');
  });
  expect(invoke).toHaveBeenLastCalledWith('set_autostart', { enabled: false });
});
