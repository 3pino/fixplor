// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';

// アプリの更新: 外枠の「fixplor vX」の行・新しい版のトースト・「バージョン情報」。土台の Updater は本物、仕組み（Tauri）の口だけ偽物。
const h = vi.hoisted(() => {
  type Ev = { event: 'Started'; data: { contentLength: number } } | { event: 'Progress'; data: { chunkLength: number } } | { event: 'Finished' };
  const state = {
    log: [] as string[],
    update: null as null | { version: string; body: string },
    checkError: null as string | null,
    holdDownload: null as null | (() => void),
  };
  const backend = {
    kind: () => 'desktop' as const,
    version: async () => '0.1.0',
    checkDesktop: async () => {
      state.log.push('check');
      if (state.checkError) throw new Error(state.checkError);
      const u = state.update;
      if (!u) return null;
      return {
        version: u.version,
        body: u.body,
        downloadAndInstall: async (on: (ev: Ev) => void) => {
          state.log.push('download');
          on({ event: 'Started', data: { contentLength: 100 } });
          on({ event: 'Progress', data: { chunkLength: 40 } });
          if (state.holdDownload) await new Promise<void>((r) => (state.holdDownload = r));
          on({ event: 'Progress', data: { chunkLength: 60 } });
          on({ event: 'Finished' });
        },
        close: async () => {},
      };
    },
    relaunch: async () => void state.log.push('relaunch'),
    fetchLatestAndroid: async () => {
      throw new Error('x');
    },
    canInstallAndroid: async () => false,
    openInstallSettings: async () => {},
    downloadAndInstallAndroid: async () => {},
    openReleasePage: async () => void state.log.push('release-page'),
  };
  return { state, backend };
});
vi.mock('./lib/stores/updater.svelte', async () => {
  const { Updater } = await import('@3pino/app-kit-web/updater');
  return { updater: new Updater(h.backend, true), RELEASES_URL: 'https://example.invalid/releases/latest' };
});
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string) => {
    switch (cmd) {
      case 'fs_start_dir': return '/home/me';
      case 'fs_places': return [{ kind: 'home', path: '/home/me', name: '' }];
      case 'fs_list': return [];
      default: throw { code: 'unsupported', message: cmd };
    }
  },
  convertFileSrc: (p: string) => p,
}));

import App from './App.svelte';
import { updater } from './lib/stores/updater.svelte';
import { bookmarks } from './lib/bookmarks.svelte';
import { updateWatchKeys } from '@3pino/app-kit-web/updater';

const { checkedAt: CHECKED_AT_KEY, notified: NOTIFIED_KEY } = updateWatchKeys('fixplor');

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};
let app: ReturnType<typeof mount> | undefined;
let target: HTMLElement;
const button = (label: string): HTMLButtonElement => {
  const b = [...document.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.getAttribute('aria-label') === label || x.textContent?.trim() === label);
  if (!b) throw new Error(`ボタンがありません: ${label}`);
  return b;
};
const aboutRow = (): HTMLElement => target.querySelector<HTMLElement>('.about-row')!;
const dot = (): Element | null => target.querySelector('.update-dot');
/** 設定のタブの中身（ホットキー・バージョン） */
const modalText = (): string => document.querySelector('[aria-label="設定"][role="region"]')?.textContent ?? '';

beforeEach(() => {
  localStorage.clear();
  bookmarks.reload();
  h.state.log.length = 0;
  h.state.update = null;
  h.state.checkError = null;
  h.state.holdDownload = null;
  updater.state = { kind: 'idle' };
  updater.version = null;
  target = document.createElement('div');
  document.body.append(target);
});
afterEach(() => {
  if (app) void unmount(app);
  app = undefined;
  document.body.innerHTML = '';
});

describe('アプリの更新', () => {
  it('shows Fixplor v0.1.0 without checking for updates or showing a toast on startup', async () => {
    app = mount(App, { target });
    await settle();
    expect(aboutRow().textContent).toContain('Fixplor v0.1.0');
    expect(dot()).toBeNull();
    expect(h.state.log).toEqual([]);
    expect(localStorage.getItem(CHECKED_AT_KEY)).toBeNull();
    expect(localStorage.getItem(NOTIFIED_KEY)).toBeNull();
    expect(document.querySelector('.toast')).toBeNull();
  });

  it('does not check or notify when the window regains focus', async () => {
    h.state.update = { version: '0.2.0', body: '直したこと\n- あれ' };
    app = mount(App, { target });
    await settle();
    localStorage.setItem(CHECKED_AT_KEY, '0');
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(h.state.log).toEqual([]);
    expect(localStorage.getItem(NOTIFIED_KEY)).toBeNull();
    expect(document.querySelector('.toast')).toBeNull();
    expect(dot()).toBeNull();
  });

  it('does not notify automatically when a newer version exists, and shows it after manual check', async () => {
    h.state.update = { version: '0.2.0', body: '直したこと\n- あれ' };
    app = mount(App, { target });
    await settle();
    expect(h.state.log).toEqual([]);
    expect(document.querySelector('.toast')).toBeNull();
    expect(localStorage.getItem(NOTIFIED_KEY)).toBeNull();
    expect(dot()).toBeNull();
    aboutRow().click();
    await settle();
    button('アップデートを確認').click();
    await settle();
    expect(h.state.log).toEqual(['check']);
    expect(document.querySelector('.toast')).toBeNull();
    expect(localStorage.getItem(NOTIFIED_KEY)).toBeNull();
    expect(modalText()).toContain('バージョン');
    expect(modalText()).toContain('v0.1.0');
    expect(modalText()).toContain('新しいバージョンがあります: v0.2.0');
    expect(modalText()).not.toContain('あれ');
    button('「設定」のタブを閉じる').click();
    await settle();
    expect(dot()!.getAttribute('aria-label')).toBe('新しいバージョンがあります');
  });

  it('shows download progress and relaunches after manual check and update', async () => {
    h.state.update = { version: '0.2.0', body: '' };
    app = mount(App, { target });
    await settle();
    aboutRow().click();
    await settle();
    button('アップデートを確認').click();
    await settle();
    h.state.holdDownload = () => {};
    button('アップデート').click();
    await settle();
    expect(modalText()).toContain('ダウンロード中');
    expect(modalText()).toContain('40%');
    expect(document.querySelector('.update-progress')).not.toBeNull();
    expect(h.state.log).not.toContain('relaunch');
    h.state.holdDownload();
    await settle();
    expect(h.state.log.slice(-2)).toEqual(['download', 'relaunch']);
    expect(modalText()).toContain('アップデートしています');
  });

  it('checks manually and reports when already on the latest version', async () => {
    app = mount(App, { target });
    await settle();
    aboutRow().click();
    await settle();
    expect(document.querySelector('.update-install')).toBeNull();
    button('アップデートを確認').click();
    await settle();
    expect(document.querySelector('.toast')!.textContent).toContain('最新です');
    expect(h.state.log.filter((l) => l === 'check')).toHaveLength(1);
    button('「設定」のタブを閉じる').click();
    await settle();
    expect(modalText()).toBe('');
  });

  it('shows the error message and release page button when manual check fails', async () => {
    h.state.checkError = 'ネットワークに接続できません';
    app = mount(App, { target });
    await settle();
    expect(h.state.log).toEqual([]);
    expect(document.querySelector('.toast')).toBeNull();
    aboutRow().click();
    await settle();
    button('アップデートを確認').click();
    await settle();
    expect(modalText()).toContain('エラー: ネットワークに接続できません');
    button('リリースページを開く').click();
    await settle();
    expect(h.state.log).toContain('release-page');
  });
});
