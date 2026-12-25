// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import SettingsView from './SettingsView.svelte';

let app: ReturnType<typeof mount> | undefined;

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
