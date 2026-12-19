import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
const android = { value: false };
vi.mock('@3pino/app-kit-web/core/platform', () => ({ isAndroid: () => android.value }));

import { SHIZUKU_TEXT } from '@3pino/app-kit-web/android';
import { allFilesGranted, fixAllFiles } from './allFiles';

describe('allFiles', () => {
  beforeEach(() => {
    invoke.mockReset();
    android.value = false;
  });

  it('Android 以外は、確認せずに許可されている扱い', async () => {
    expect(await allFilesGranted()).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('Android では、プラグインの check の結果を返す', async () => {
    android.value = true;
    invoke.mockResolvedValue({ granted: false });
    expect(await allFilesGranted()).toBe(false);
    expect(invoke).toHaveBeenCalledWith('plugin:fixplor-storage|check');
  });

  it('確認できないときは、許可されていないものとして扱う', async () => {
    android.value = true;
    invoke.mockRejectedValue(new Error('x'));
    expect(await allFilesGranted()).toBe(false);
  });

  it('「直す」は、Shizuku の fix に all_files を渡す', async () => {
    invoke.mockResolvedValue({ state: 'ready', manager: null, items: [{ id: 'all_files', ok: true, error: null }] });
    expect(await fixAllFiles()).toBeNull();
    expect(invoke).toHaveBeenCalledWith('plugin:shizuku|fix', { items: ['all_files'] });
  });

  it('returns the shared message when Shizuku is not running', async () => {
    invoke.mockResolvedValue({ state: 'not_running', manager: null, items: [{ id: 'all_files', ok: false, error: 'shizuku_not_running' }] });
    expect(await fixAllFiles()).toBe(SHIZUKU_TEXT.not_running);
  });
});
