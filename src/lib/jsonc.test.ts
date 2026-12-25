// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { formatSettingsJsonc, parseJsonc, stripJsonc } from './jsonc';
import { applyConfigDocument, exportConfigDocument } from './configStore';
import { settings } from './settings.svelte';
import { hotkeys } from './hotkeys.svelte';
import { bookmarks } from './bookmarks.svelte';

describe('JSONC パーサーと設定ファイル同期', () => {
  beforeEach(() => {
    localStorage.clear();
    settings.reload();
    hotkeys.reload();
    bookmarks.reload();
  });

  it('行コメント・ブロックコメント・末尾カンマ・文字列内のスラッシュを正しく扱う', () => {
    const raw = `\uFEFF// 設定ヘッダー\n{\n  /* ブロック\n     コメント */\n  "showHidden": true,\n  "url": "https://example.com//a/*b*/",\n  "arr": [1, 2,],\n}\n`;
    expect(parseJsonc(raw)).toEqual({
      showHidden: true,
      url: 'https://example.com//a/*b*/',
      arr: [1, 2],
    });
    expect(() => JSON.parse(stripJsonc(raw))).not.toThrow();
  });

  it('設定の書き出し（コメント付き JSONC）と再読み込みを往復できる', () => {
    settings.showHidden = true;
    hotkeys.set('tab.new', ['Ctrl+Shift+T']);
    const text = formatSettingsJsonc(exportConfigDocument());
    expect(text).toContain('// Fixplor 設定ファイル (JSONC');
    expect(text).toContain('// 隠しファイル・フォルダを表示するか');

    // 別状態に書き換えた後、JSONC を適用すると元に戻る
    localStorage.clear();
    settings.reload();
    hotkeys.reload();
    expect(settings.showHidden).toBe(false);

    applyConfigDocument(parseJsonc(text));
    expect(settings.showHidden).toBe(true);
    expect(hotkeys.keys('tab.new')).toEqual(['Ctrl+Shift+T']);
  });

  it('writes the default view with its comment, reads a hand-written one, and takes an unknown one as details', () => {
    const text = formatSettingsJsonc(exportConfigDocument());
    expect(text).toContain('// 表示の指定が無いフォルダの表示（"details": 詳細、"grid": アイコン）');
    expect(text).toContain('"defaultView": "details"');

    applyConfigDocument(parseJsonc('{ "defaultView": "grid", }'));
    expect(settings.defaultView).toBe('grid');
    expect(exportConfigDocument().defaultView).toBe('grid');

    applyConfigDocument({ defaultView: 'hologram' });
    expect(settings.defaultView).toBe('details');
    expect(exportConfigDocument().defaultView).toBe('details');

    // a value that is not a string, or a file without the key, leaves the current one
    settings.defaultView = 'grid';
    applyConfigDocument({ defaultView: 1 });
    applyConfigDocument({ showHidden: false });
    expect(settings.defaultView).toBe('grid');
  });

  it('keeps the views chosen per folder, with their mark, through the file', () => {
    const dirs = { docs: { view: 'details', viewChosen: true, sortKey: 'name', sortOrder: 'asc' } };
    settings.dirs = dirs;
    const text = formatSettingsJsonc(exportConfigDocument());
    expect(text).toContain('"details" の指定には "viewChosen": true。false は指定なし');
    settings.dirs = {};
    applyConfigDocument(parseJsonc(text));
    applyConfigDocument({ defaultView: 'grid' });
    expect(settings.dirs).toEqual(dirs);
  });

  it('does not undo a default view chosen in another window when this one saves the file', () => {
    // another window stored it; this window still holds the one it read before
    localStorage.setItem('fixplor.defaultView', 'grid');
    expect(settings.defaultView).toBe('details');
    settings.dirs = { docs: { view: 'details', viewChosen: false, sortKey: 'size', sortOrder: 'asc' } };
    const text = formatSettingsJsonc(exportConfigDocument());
    applyConfigDocument(parseJsonc(text)); // read at the next start
    expect(settings.defaultView).toBe('grid');
  });
});
