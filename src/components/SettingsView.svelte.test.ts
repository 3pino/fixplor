// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { settings } from '../lib/settings.svelte';
import SettingsView from './SettingsView.svelte';

let app: ReturnType<typeof mount> | undefined;

const mock = vi.hoisted(() => ({ invoke: vi.fn(async (_cmd: string): Promise<unknown> => undefined) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke }));

afterEach(() => {
  if (app) void unmount(app);
  app = undefined;
  document.body.innerHTML = '';
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) {
    flushSync();
    await tick();
  }
};
const updater = { loadVersion: async () => {}, supported: false, version: '', state: { status: 'idle' } } as never;

describe('default view row', () => {
  it('is chosen with the shared picker on Android', async () => {
    const platform = window as unknown as Record<string, unknown>;
    platform.__APP_PLATFORM__ = { os: 'android', desktop: false, android: true, capabilities: null };
    const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 16)');
    try {
      app = mount(SettingsView, { target: document.body, props: { updater } });
      await settle();
      document.querySelector<HTMLButtonElement>('.settings-default-view .picker-trigger')!.click();
      await settle();
      const options = [...document.querySelectorAll<HTMLButtonElement>('.picker [role="menuitemradio"]')];
      expect(options.map((o) => o.textContent?.trim())).toEqual(['詳細', 'アイコン']);
      options[1].click();
      await settle();
      expect(settings.defaultView).toBe('grid');
    } finally {
      settings.defaultView = 'details';
      userAgent.mockRestore();
      delete platform.__APP_PLATFORM__;
    }
  });
});

describe('診断ログ', () => {
  it('「アプリについて」から開く。サーバーに接続できなくても保存とコピーができ、「戻る」で設定に戻る', async () => {
    const platform = window as unknown as Record<string, unknown>;
    platform.__TAURI_INTERNALS__ = {};
    mock.invoke.mockImplementation(async (cmd) => {
      if (cmd === 'autostart_enabled') return false;
      if (cmd === 'plugin:diag|diag_build') return { reportId: 1, filename: 'fixplor-log.txt', bytes: 13, truncated: false, createdAt: '', text: '===== app =====' };
      if (cmd === 'plugin:diag|diag_server_status') return { configured: true, supported: false, offline: true };
      return undefined;
    });
    try {
      let back: (() => void) | undefined;
      app = mount(SettingsView, { target: document.body, props: { updater, addBack: (run: () => void) => ((back = run), () => {}) } });
      await settle();
      const list = document.querySelector<HTMLElement>('.settings-body')!;
      list.scrollTop = 240;
      document.querySelector<HTMLElement>('.diag-row')!.click();
      await settle();
      // 隠れた一覧の位置は、ブラウザーが失う
      list.scrollTop = 0;
      const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
      // The report is built when asked for
      button('作成')!.click();
      await vi.waitFor(() => {
        flushSync();
        expect(button('保存')?.disabled).toBe(false);
      });
      expect(button('コピー')!.disabled).toBe(false);
      expect(button('サーバーに送信')).toBeUndefined();
      expect(document.querySelector('.settings-bar')!.closest('[hidden]')).not.toBeNull();
      back!();
      await settle();
      expect(document.querySelector('.diag-row')!.closest('[hidden]')).toBeNull();
      expect(document.querySelector('.diag-page')).toBeNull();
      // 同じ一覧の、開く前の位置に戻る
      expect(document.querySelector('.settings-body')).toBe(list);
      expect(list.scrollTop).toBe(240);
    } finally {
      delete platform.__TAURI_INTERNALS__;
    }
  });
});

describe('設定の画面の戻る操作', () => {
  it('タブを切り替えて戻っても、ルールの編集のダイアログが画面より先に閉じる', async () => {
    const layers: (() => void)[] = [];
    const addBack = (run: () => void): (() => void) => {
      layers.push(run);
      return () => {
        const i = layers.indexOf(run);
        if (i >= 0) layers.splice(i, 1);
      };
    };
    const props = $state({
      updater: { loadVersion: async () => {}, supported: false, version: '', state: { status: 'idle' } } as never,
      active: true,
      addBack,
    });
    app = mount(SettingsView, { target: document.body, props });
    await settle();
    document.querySelector<HTMLElement>('.settings-link-rules')!.click();
    await settle();
    document.querySelector<HTMLElement>('.rule-add')!.click();
    await settle();
    expect(layers).toHaveLength(2);

    props.active = false;
    await settle();
    expect(layers).toHaveLength(0);
    props.active = true;
    await settle();
    expect(layers).toHaveLength(2);

    layers.pop()!();
    await settle();
    expect(document.querySelector('.rule-editor')).toBeNull();
    expect(document.querySelector('.rule-add')).not.toBeNull();
  });
});
