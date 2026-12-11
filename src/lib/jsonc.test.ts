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
    expect(text).toContain('// fixplor 設定ファイル (JSONC');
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
});
