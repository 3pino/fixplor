// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import DiagnosticsSettings from './DiagnosticsSettings.svelte';

const mock = vi.hoisted(() => ({ invoke: vi.fn(), copyText: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke }));
vi.mock('@3pino/app-kit-web/core/clipboard', () => ({ copyText: mock.copyText }));

let app: ReturnType<typeof mount> | undefined;
const notify = vi.fn();
const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
function show(android = false): void {
  app = mount(DiagnosticsSettings, { target: document.body, props: { android, notify } });
  flushSync();
}

beforeEach(() => {
  mock.invoke.mockReset();
  mock.copyText.mockReset();
  notify.mockClear();
});
afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  document.body.innerHTML = '';
});

it('デスクトップの保存は、書き出しが終わったら保存先を知らせる', async () => {
  mock.invoke.mockResolvedValue(undefined);
  show();
  button('保存')!.click();
  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('ログをダウンロードフォルダに保存しました'));
  expect(mock.invoke).toHaveBeenCalledExactlyOnceWith('diagnostics_export');
  expect(button('共有')).toBeUndefined();
});

it('Android では共有を出す。失敗したら知らせ、やり直せる', async () => {
  mock.invoke.mockRejectedValueOnce(new Error('failed'));
  show(true);
  expect(button('保存')).toBeUndefined();
  button('共有')!.click();
  await vi.waitFor(() => {
    flushSync();
    expect(notify).toHaveBeenCalledWith('ログを共有できませんでした', 'error');
    expect(button('共有')!.disabled).toBe(false);
  });
  expect(mock.invoke).toHaveBeenCalledExactlyOnceWith('diagnostics_export');
});

it('コピーは診断ログの本文をクリップボードへ渡す', async () => {
  mock.invoke.mockResolvedValue('Fixplor 診断ログ\n');
  mock.copyText.mockResolvedValue(true);
  show();
  button('コピー')!.click();
  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('ログをコピーしました'));
  expect(mock.invoke).toHaveBeenCalledExactlyOnceWith('diagnostics_report');
  expect(mock.copyText).toHaveBeenCalledExactlyOnceWith('Fixplor 診断ログ\n');
});
