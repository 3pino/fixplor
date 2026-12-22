// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import IndexSettings from './IndexSettings.svelte';
import { indexIgnore } from '../lib/indexIgnore.svelte';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

let app: ReturnType<typeof mount> | undefined;
let target: HTMLElement;
const DEFAULTS = ['.*', 'node_modules', '/proc'];

function fakeFs(status = { building: false, count: 42, updated: 1_700_000_000_000, tookMs: 12_345 }) {
  return {
    dirIndexStatus: vi.fn(async () => status),
    dirIndexDefaults: vi.fn(async () => DEFAULTS),
    dirIndexConfigure: vi.fn(async (_ignore: string[], _rebuild: boolean) => {}),
  };
}

beforeEach(() => {
  localStorage.clear();
  indexIgnore.reload();
  target = document.createElement('div');
  document.body.append(target);
});
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  target.remove();
});

const area = (): HTMLTextAreaElement => target.querySelector<HTMLTextAreaElement>('.index-ignore')!;
const btn = (cls: string): HTMLButtonElement => target.querySelector<HTMLButtonElement>(`.${cls}`)!;
const type = async (text: string): Promise<void> => {
  area().value = text;
  area().dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
};

describe('設定: フォルダのインデックス', () => {
  it('保存が無ければ既定の一覧を出し、インデックスの件数を案内する。何も変えていないので、保存は押せない', async () => {
    app = mount(IndexSettings, { target, props: { fs: fakeFs() } });
    await settle();
    expect(area().value).toBe(DEFAULTS.join('\n'));
    expect(target.querySelector('.index-status')!.textContent).toContain('42 件');
    // 作成にかかった時間
    expect(target.querySelector('.index-status')!.textContent).toContain('作成に 12.3 秒');
    expect(btn('index-apply').disabled).toBe(true);
    expect(btn('index-reset').disabled).toBe(true);
    expect(btn('index-rebuild').disabled).toBe(false);
  });

  it('書き換えて「保存して作り直す」: 整えて保存し、すぐ作り直すよう頼む', async () => {
    const fs = fakeFs();
    app = mount(IndexSettings, { target, props: { fs } });
    await settle();
    await type('node_modules\n\n  build-*  \n# メモ\n/srv/cache');
    expect(btn('index-apply').disabled).toBe(false);
    // 書き換え中は、一覧を変えずに作り直すことはできない
    expect(btn('index-rebuild').disabled).toBe(true);
    btn('index-apply').click();
    await settle();
    expect(indexIgnore.custom).toEqual(['node_modules', 'build-*', '/srv/cache']);
    expect(fs.dirIndexConfigure).toHaveBeenCalledWith(['node_modules', 'build-*', '/srv/cache'], true);
    expect(area().value).toBe('node_modules\nbuild-*\n/srv/cache');
    expect(btn('index-apply').disabled).toBe(true);
  });

  it('保存した一覧を出す。「初期値に戻す」は、押しただけでは保存せず、保存すると「既定」に戻る', async () => {
    indexIgnore.set(['only']);
    const fs = fakeFs();
    app = mount(IndexSettings, { target, props: { fs } });
    await settle();
    expect(area().value).toBe('only');
    btn('index-reset').click();
    await settle();
    expect(area().value).toBe(DEFAULTS.join('\n'));
    expect(indexIgnore.custom).toEqual(['only']);
    btn('index-apply').click();
    await settle();
    expect(indexIgnore.custom).toBeNull();
    expect(fs.dirIndexConfigure).toHaveBeenCalledWith(DEFAULTS, true);
  });

  it('「作り直す」は一覧を変えずに、いまの一覧で作り直す。作成中は押せない', async () => {
    const fs = fakeFs();
    app = mount(IndexSettings, { target, props: { fs } });
    await settle();
    btn('index-rebuild').click();
    await settle();
    expect(fs.dirIndexConfigure).toHaveBeenCalledWith(DEFAULTS, true);
    unmount(app);
    app = mount(IndexSettings, { target, props: { fs: fakeFs({ building: true, count: 5, updated: 0, tookMs: 0 }) } });
    await settle();
    expect(target.querySelector('.index-status')!.textContent).toContain('作成中');
    expect(btn('index-rebuild').disabled).toBe(true);
  });

  it('Windows の NTFS サービスの状態と操作ボタンを表示し、UAC キャンセルを案内する', async () => {
    const ntfsServiceStatus = vi.fn(async () => ({
      state: 'notInstalled' as const,
      drives: [],
      version: '',
      updateAvailable: false,
      installerAvailable: true,
      installed: false,
    }));
    const ntfsServiceInstall = vi.fn(async () => 'cancelled' as const);
    app = mount(IndexSettings, { target, props: { fs: { ...fakeFs(), ntfsServiceStatus, ntfsServiceInstall } } });
    await settle();
    expect(target.querySelector('.ntfs-status')!.textContent).toContain('未インストールです');
    btn('ntfs-install').click();
    await settle();
    expect(ntfsServiceInstall).toHaveBeenCalledTimes(1);
    expect(target.querySelector('.ntfs-message')!.textContent).toContain('キャンセルされました');

    unmount(app);
    app = mount(IndexSettings, {
      target,
      props: {
        fs: {
          ...fakeFs(),
          ntfsServiceStatus: vi.fn(async () => ({
            state: 'active' as const,
            drives: ['C:', 'D:'],
            version: '0.1.70',
            updateAvailable: true,
            installerAvailable: true,
            installed: true,
          })),
          ntfsServiceInstall: vi.fn(async () => 'completed' as const),
          ntfsServiceUninstall: vi.fn(async () => 'completed' as const),
        },
      },
    });
    await settle();
    expect(target.querySelector('.ntfs-status')!.textContent).toContain('C:, D:');
    expect(target.querySelector('.ntfs-status')!.textContent).toContain('更新があります');
    expect(btn('ntfs-update')).not.toBeNull();
    expect(btn('ntfs-uninstall')).not.toBeNull();

    unmount(app);
    app = mount(IndexSettings, {
      target,
      props: {
        fs: {
          ...fakeFs(),
          ntfsServiceStatus: vi.fn(async () => ({
            state: 'stopped' as const,
            drives: [],
            version: '',
            updateAvailable: false,
            installerAvailable: true,
            installed: true,
          })),
          ntfsServiceStart: vi.fn(async () => 'completed' as const),
          ntfsServiceUninstall: vi.fn(async () => 'completed' as const),
        },
      },
    });
    await settle();
    expect(target.querySelector('.ntfs-status')!.textContent).toContain('停止中です');
    expect(btn('ntfs-start')).not.toBeNull();
    expect(btn('ntfs-uninstall')).not.toBeNull();
  });
});
