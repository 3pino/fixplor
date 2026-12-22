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

const NONE: NtfsServiceStatus = { state: 'notInstalled', drives: [], building: [], tooLarge: [], revision: 0, updateAvailable: false, installerAvailable: true };

async function show(service: Partial<NtfsServiceStatus>, options: { count?: number; run?: () => Promise<'completed' | 'cancelled'> } = {}) {
  if (app) unmount(app);
  const status = vi.fn(async (): Promise<NtfsServiceStatus | null> => ({ ...NONE, ...service }));
  const run = vi.fn(options.run ?? (async () => 'completed' as const));
  const fs = {
    dirIndexStatus: async () => ({ building: false, count: options.count ?? 0, updated: 0, tookMs: 0 }),
    dirIndexDefaults: async () => ['.*'],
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
  it('入っていなければ、インストールを出す。キャンセルしたら、そう伝える', async () => {
    const { run } = await show({}, { run: async () => 'cancelled' });
    expect(text('ntfs-status')).toContain('未インストールです');
    expect(buttons()).toEqual(['install']);
    target.querySelector<HTMLButtonElement>('.ntfs-install')!.click();
    await settle();
    expect(run).toHaveBeenCalledWith('install');
    expect(target.textContent).toContain('キャンセルされました');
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
    expect(text('ntfs-status')).toContain('古い版');
    expect(buttons()).toEqual(['update', 'uninstall']);
    await show({ state: 'incompatible', revision: 9 });
    expect(text('ntfs-status')).toContain('Fixplor を更新してください');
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
    expect(text('ntfs-status')).toContain('読み込み中です（C:）');
    status.mockResolvedValue({ ...NONE, state: 'active', drives: ['C:'], tooLarge: ['D:'], revision: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(text('ntfs-status')).toContain('使用中です（C:）');
    expect(text('ntfs-status')).toContain('対象外です（D:）');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(status).toHaveBeenCalledTimes(2);
  });

  it('サービスが全部を受け持つときは、空のインデックスの件数を出さない。前の分があれば、何のためのものかを添える', async () => {
    await show({ state: 'active', drives: ['C:'], revision: 1 });
    expect(target.querySelector('.index-status')).toBeNull();
    await show({ state: 'active', drives: ['C:'], revision: 1 }, { count: 42 });
    expect(text('index-status')).toContain('サービスが使えないドライブ用: 42 件');
    await show({}, { count: 42 });
    expect(text('index-status')).not.toContain('サービス');
  });
});
