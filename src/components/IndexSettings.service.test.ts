// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import IndexSettings from './IndexSettings.svelte';
import type { NtfsServiceStatus } from '../lib/fs/local';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    await vi.advanceTimersByTimeAsync(0);
    flushSync();
  }
};

let app: ReturnType<typeof mount> | undefined;
let target: HTMLElement;

const NONE: NtfsServiceStatus = { state: 'notInstalled', drives: [], building: [], revision: 0, updateAvailable: false, installerAvailable: true };

async function show(service: Partial<NtfsServiceStatus>, options: { count?: number; run?: () => Promise<'completed' | 'cancelled'> } = {}) {
  if (app) unmount(app);
  const status = vi.fn(async (): Promise<NtfsServiceStatus | null> => ({ ...NONE, ...service }));
  const run = vi.fn(options.run ?? (async () => 'completed' as const));
  const fs = {
    dirIndexStatus: async () => ({ building: false, count: options.count ?? 0 }),
    dirIndexDefaults: async () => ['.*'],
    dirIndexIgnore: async () => null,
    dirIndexSave: async () => {},
    dirIndexConfigure: async () => {},
    ntfsService: { status, run },
  };
  app = mount(IndexSettings, { target, props: { fs } });
  await settle();
  return { status, run };
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  target = document.createElement('div');
  document.body.append(target);
});
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  target.remove();
  vi.useRealTimers();
});

const text = (cls: string): string => target.querySelector(`.${cls}`)?.textContent ?? '';
const buttons = (): string[] => ['install', 'update', 'start', 'retry', 'uninstall'].filter((b) => target.querySelector(`.ntfs-${b}`));

describe('設定: NTFS 索引サービス', () => {
  it('入っていなければ、インストールを出す。キャンセルしたら、何も出さない', async () => {
    const { run } = await show({}, { run: async () => 'cancelled' });
    expect(text('ntfs-status')).toContain('未インストール');
    expect(buttons()).toEqual(['install']);
    target.querySelector<HTMLButtonElement>('.ntfs-install')!.click();
    await settle();
    expect(run).toHaveBeenCalledWith('install');
    expect(target.querySelector('.ntfs-message')).toBeNull();
  });

  it('失敗したら、返ってきた 1 文を出す', async () => {
    await show({}, { run: async () => Promise.reject(new Error('インストールできません')) });
    target.querySelector<HTMLButtonElement>('.ntfs-install')!.click();
    await settle();
    expect(text('ntfs-message')).toBe('インストールできません');
  });

  it('同梱のインストーラーが無いビルドでは、インストールも更新も出さない', async () => {
    await show({ installerAvailable: false });
    expect(buttons()).toEqual([]);
    await show({ state: 'active', drives: ['C:'], revision: 1, updateAvailable: true, installerAvailable: false });
    expect(buttons()).toEqual(['uninstall']);
  });

  it('止まっていても、通信の形が違っても、更新があれば更新できる', async () => {
    await show({ state: 'stopped', revision: 1, updateAvailable: true });
    expect(buttons()).toEqual(['update', 'start', 'uninstall']);
    await show({ state: 'incompatible', revision: 1, updateAvailable: true });
    expect(text('ntfs-status')).toContain('更新が必要');
    expect(buttons()).toEqual(['update', 'uninstall']);
    await show({ state: 'incompatible', revision: 9 });
    expect(text('ntfs-status')).toContain('Fixplor の更新が必要');
    expect(buttons()).toEqual(['uninstall']);
  });

  it('応答が無いときは、もう一度確かめられる', async () => {
    const { status } = await show({ state: 'unavailable', revision: 1 });
    expect(buttons()).toEqual(['retry', 'uninstall']);
    target.querySelector<HTMLButtonElement>('.ntfs-retry')!.click();
    await settle();
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('読み込み中は、終わるまで様子を見に来る', async () => {
    const { status } = await show({ state: 'active', building: ['C:'], revision: 1 });
    expect(text('ntfs-status')).toContain('作成中');
    status.mockResolvedValue({ ...NONE, state: 'active', drives: ['C:'], revision: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(text('ntfs-status')).toContain('使用中');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('動いていて、受け持つドライブが無ければ、状態を出さない', async () => {
    await show({ state: 'active', revision: 1 });
    expect(target.querySelector('.ntfs-status')).toBeNull();
  });

  it('サービスが全部を受け持つときは、空のインデックスの件数を出さない', async () => {
    await show({ state: 'active', drives: ['C:'], revision: 1 });
    expect(target.querySelector('.index-status')).toBeNull();
    await show({ state: 'active', drives: ['C:'], revision: 1 }, { count: 42 });
    expect(text('index-status').trim()).toBe('42 件');
  });
});
