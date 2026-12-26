// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { startUiTrace, uiTrace } from './uiTrace';

const mock = vi.hoisted(() => ({ invoke: vi.fn(async (_cmd: string, _args?: unknown) => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke }));

const sent = (): string[] =>
  mock.invoke.mock.calls
    .filter(([cmd]) => cmd === 'plugin:diag|diag_write_batch')
    .flatMap(([, args]) => (args as { entries: { message: string }[] }).entries.map((e) => e.message));

it('起動・設定・画面のエラーを、決まった名前と番号のみで送る', async () => {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  startUiTrace();
  uiTrace('settings-close', 2);
  const error = new Error('/home/taro/secret.txt を読めません');
  window.dispatchEvent(new ErrorEvent('error', { message: error.message, filename: 'http://localhost/taro.js', lineno: 12, error }));
  window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new Error('password=hunter2') }));
  console.error(error.message);
  window.dispatchEvent(new Event('pagehide'));
  await vi.waitFor(() => expect(sent().sort()).toEqual(['script-error line=12', 'settings-close 2', 'startup 0', 'unhandled-rejection']));
  expect(JSON.stringify(mock.invoke.mock.calls)).not.toMatch(/taro|hunter2/);
  consoleError.mockRestore();
});
