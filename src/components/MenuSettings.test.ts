// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import MenuSettings from './MenuSettings.svelte';
import { settings } from '../lib/settings.svelte';

let app: ReturnType<typeof mount> | undefined;
const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
};
const toggle = (which: string, name: string): HTMLElement => document.querySelector<HTMLElement>(`.menu-settings-${which} [role="switch"][aria-label="${name}を表示"]`)!;

beforeEach(async () => {
  document.body.innerHTML = '';
  localStorage.clear();
  settings.menus = {};
  app = mount(MenuSettings, { target: document.body });
  await settle();
});
afterEach(() => {
  if (app) void unmount(app);
  app = undefined;
});

describe('設定の「右クリックのメニュー」', () => {
  it('項目の右クリックと空きの右クリックの 2 つ。項目の右クリックは既定で zip/7z 圧縮以外を出す', () => {
    expect(document.querySelectorAll('[class*="menu-settings-entry"], [class*="menu-settings-space"]').length).toBeGreaterThan(0);
    expect(toggle('entry', 'コピー').getAttribute('aria-checked')).toBe('true');
    expect(toggle('entry', '圧縮…').getAttribute('aria-checked')).toBe('true');
    expect(toggle('entry', 'zip 圧縮').getAttribute('aria-checked')).toBe('false');
    expect(toggle('entry', '7z 圧縮').getAttribute('aria-checked')).toBe('false');
    expect(toggle('space', '貼り付け').getAttribute('aria-checked')).toBe('true');
    expect(document.querySelector('.menu-settings-entry')!.textContent).toContain('プロパティ');
    expect(document.querySelector('.menu-settings-space')!.textContent).toContain('新しいファイル');
  });

  it('上端の行: 非表示・通常時表示・選択時表示・表示から選ぶ。初めは、隠しファイル・新しいファイル・新しいフォルダ以外を表示。選んだとおり保存する', async () => {
    const mode = (name: string): string | null => document.querySelector(`.menu-settings-header [role="radiogroup"][aria-label="${name}を表示するとき"] [aria-checked="true"]`)?.textContent?.trim() ?? null;
    const pick = (name: string, label: string): void => [...document.querySelectorAll<HTMLElement>(`.menu-settings-header [role="radiogroup"][aria-label="${name}を表示するとき"] [role="radio"]`)].find((b) => b.textContent?.trim() === label)!.click();
    expect(mode('コピー')).toBe('表示');
    expect(mode('再読み込み')).toBe('表示');
    expect(mode('新しいフォルダ')).toBe('非表示');
    expect(mode('隠しファイルの表示')).toBe('非表示');
    pick('新しいフォルダ', '表示');
    await settle();
    expect(mode('新しいフォルダ')).toBe('表示');
    // 一度決めたら、既定で出さないもの（隠しファイル・新しいファイル）はそのまま、あとは決めたとおり
    expect(settings.menus.header?.hidden).toEqual(expect.arrayContaining(['hidden', 'newFile']));
    expect(settings.menus.header?.hidden).not.toContain('newFolder');
    pick('コピー', '選択時表示');
    pick('パス', '通常時表示');
    await settle();
    expect(settings.menus.header?.when).toEqual({ copy: 'selected', path: 'normal' });
    expect(JSON.parse(localStorage.getItem('fixplor.menus')!).header.when).toEqual({ copy: 'selected', path: 'normal' });
    pick('コピー', '非表示');
    await settle();
    expect(settings.menus.header?.hidden).toContain('copy');
    expect(settings.menus.header?.when).toEqual({ path: 'normal' });
    (document.querySelector('.menu-settings-header .menu-settings-reset') as HTMLElement).click();
    await settle();
    expect(settings.menus.header).toBeUndefined();
    expect(mode('コピー')).toBe('表示');
    expect(mode('新しいフォルダ')).toBe('非表示');
  });

  it('≡ メニュー: 初めは、上端の行と同じ項目のうち、隠しファイル・新しいファイル・新しいフォルダ・表示・並び替えだけ出す。出さないものを選ぶと保存され、全部出さなくても警告は出さない', async () => {
    expect(toggle('popup', '隠しファイルの表示').getAttribute('aria-checked')).toBe('true');
    expect(toggle('popup', '並び替え').getAttribute('aria-checked')).toBe('true');
    expect(toggle('popup', 'コピー').getAttribute('aria-checked')).toBe('false');
    expect(toggle('popup', '検索').getAttribute('aria-checked')).toBe('false');
    toggle('popup', '並び替え').click();
    toggle('popup', 'コピー').click();
    await settle();
    expect(settings.menus.popup?.hidden).toEqual(expect.arrayContaining(['sort', 'cut', 'search']));
    expect(settings.menus.popup?.hidden).not.toContain('copy');
    expect(JSON.parse(localStorage.getItem('fixplor.menus')!).popup.hidden).toContain('sort');
    for (const item of ['隠しファイルの表示', '新しいファイル', '新しいフォルダ', '表示']) toggle('popup', item).click();
    await settle();
    expect(document.querySelector('.menu-settings-popup')!.textContent).not.toContain('メニューは出ません');
  });

  it('出す・出さないを切り替えると、保存される（もう一方のメニューは変えない）。既定に戻せる', async () => {
    toggle('entry', '切り取り').click();
    await settle();
    expect(settings.menus.entry?.hidden).toEqual(expect.arrayContaining(['compressZip', 'compress7z', 'cut']));
    expect(settings.menus.space).toBeUndefined();
    expect(JSON.parse(localStorage.getItem('fixplor.menus')!).entry.hidden).toEqual(expect.arrayContaining(['compressZip', 'compress7z', 'cut']));
    expect(toggle('entry', '切り取り').getAttribute('aria-checked')).toBe('false');
    (document.querySelector('.menu-settings-entry .menu-settings-reset') as HTMLElement).click();
    await settle();
    expect(settings.menus).toEqual({});
    expect(toggle('entry', '切り取り').getAttribute('aria-checked')).toBe('true');
  });

  it('全部を出さないと、メニューが出ないと知らせる', async () => {
    for (const name of ['貼り付け', '新しいファイル', 'アップロード']) toggle('space', name).click();
    await settle();
    expect(document.querySelector('.menu-settings-space')!.textContent).toContain('メニューは出ません');
    expect(document.querySelector('.menu-settings-entry')!.textContent).not.toContain('メニューは出ません');
  });
});
