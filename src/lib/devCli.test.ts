// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureDom, type DomMode } from '@3pino/app-kit-web/dev';
import PlaceDialog from '../components/PlaceDialog.svelte';
import { startDevCli } from './devCli';

const bridge = vi.hoisted(() => ({ label: 'main', start: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: bridge.label }) }));
vi.mock('@3pino/app-kit-web/dev', async (load) => ({
  ...(await load<typeof import('@3pino/app-kit-web/dev')>()),
  startDevCliBridge: bridge.start,
}));

afterEach(() => {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  bridge.label = 'main';
  bridge.start.mockClear();
  document.body.innerHTML = '';
});

describe('開発者 CLI の画面側', () => {
  it('メインのウィンドウでだけ始め、モバイル表示の切り替えは渡さない', async () => {
    await startDevCli();
    expect(bridge.start).not.toHaveBeenCalled(); // ブラウザ

    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    bridge.label = 'win-launch-0';
    await startDevCli();
    expect(bridge.start).not.toHaveBeenCalled();

    bridge.label = 'main';
    await startDevCli();
    expect(bridge.start).toHaveBeenCalledExactlyOnceWith();
  });

  it('接続先のダイアログの秘密は、表示していても dom の結果に出ない', () => {
    const target = document.body.appendChild(document.createElement('div'));
    const app = mount(PlaceDialog, {
      target,
      props: {
        place: { id: 'p1', name: 'nas', url: 'sftp://host/dir/' },
        saved: { user: 'taro', password: 'dummy-password', key: 'dummy-private-key' },
        onsave: async () => null,
        onclose: () => {},
      },
    });
    // 目のボタンで、パスワードと秘密鍵を表示する
    for (const label of ['パスワードを表示', '秘密鍵を表示']) document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click();
    flushSync();
    expect(document.querySelector<HTMLInputElement>('#place-password')!.value).toBe('dummy-password');
    expect(document.querySelector<HTMLTextAreaElement>('#place-key')!.value).toBe('dummy-private-key');

    const modes: DomMode[] = [{ kind: 'outer' }, { kind: 'inner' }, { kind: 'text' }, { kind: 'attr', name: 'value' }];
    for (const mode of modes) {
      for (const selector of ['body', '#place-password', '#place-key']) {
        const found = captureDom(document, { selector, mode, all: true, maxBytes: 1 << 20, limit: 20 });
        expect(found.ok).toBe(true);
        expect(JSON.stringify(found)).not.toMatch(/dummy-(password|private-key)/);
      }
    }
    void unmount(app);
  });
});
