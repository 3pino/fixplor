// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import IndexSettings from './IndexSettings.svelte';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};

let app: ReturnType<typeof mount> | undefined;
let target: HTMLElement;
const DEFAULTS = ['.*', 'node_modules', '/proc'];

function fakeFs(status = { building: false, count: 42 }, custom: string[] | null = null) {
  let saved = custom;
  return {
    dirIndexStatus: vi.fn(async () => status),
    dirIndexDefaults: vi.fn(async () => DEFAULTS),
    dirIndexIgnore: vi.fn(async () => saved),
    dirIndexSave: vi.fn(async (ignore: string[] | null) => {
      saved = ignore;
    }),
    dirIndexConfigure: vi.fn(async (_ignore: string[], _rebuild: boolean) => {}),
    ntfsService: null,
  };
}

beforeEach(() => {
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
    expect(btn('index-apply').disabled).toBe(true);
    expect(btn('index-reset').disabled).toBe(true);
    expect(btn('index-rebuild').disabled).toBe(false);
  });

  it('書き換えて「保存して再作成」: 整えて保存し、すぐ作り直すよう頼む', async () => {
    const fs = fakeFs();
    app = mount(IndexSettings, { target, props: { fs } });
    await settle();
    await type('node_modules\n\n  build-*  \n# メモ\n/srv/cache');
    expect(btn('index-apply').disabled).toBe(false);
    // 書き換え中は、一覧を変えずに作り直すことはできない
    expect(btn('index-rebuild').disabled).toBe(true);
    btn('index-apply').click();
    await settle();
    expect(fs.dirIndexSave).toHaveBeenCalledWith(['node_modules', 'build-*', '/srv/cache']);
    expect(fs.dirIndexConfigure).toHaveBeenCalledWith(['node_modules', 'build-*', '/srv/cache'], true);
    expect(area().value).toBe('node_modules\nbuild-*\n/srv/cache');
    expect(btn('index-apply').disabled).toBe(true);
  });

  it('保存した一覧を出す。「初期値に戻す」は、押しただけでは保存せず、保存すると「既定」に戻る', async () => {
    const fs = fakeFs(undefined, ['only']);
    app = mount(IndexSettings, { target, props: { fs } });
    await settle();
    expect(area().value).toBe('only');
    btn('index-reset').click();
    await settle();
    expect(area().value).toBe(DEFAULTS.join('\n'));
    expect(fs.dirIndexSave).not.toHaveBeenCalled();
    btn('index-apply').click();
    await settle();
    expect(fs.dirIndexSave).toHaveBeenCalledWith(null);
    expect(fs.dirIndexConfigure).toHaveBeenCalledWith(DEFAULTS, true);
  });

  it('rebuild keeps the list, and cannot be pressed while it runs; with an index already there it reads as an update', async () => {
    const fs = fakeFs();
    app = mount(IndexSettings, { target, props: { fs } });
    await settle();
    btn('index-rebuild').click();
    await settle();
    expect(fs.dirIndexConfigure).toHaveBeenCalledWith(DEFAULTS, true);
    unmount(app);
    app = mount(IndexSettings, { target, props: { fs: fakeFs({ building: true, count: 5 }) } });
    await settle();
    expect(target.querySelector('.index-status')!.textContent).toContain('更新中');
    expect(btn('index-rebuild').disabled).toBe(true);
    unmount(app);
    app = mount(IndexSettings, { target, props: { fs: fakeFs({ building: true, count: 0 }) } });
    await settle();
    expect(target.querySelector('.index-status')!.textContent).toContain('作成中');
  });
});
