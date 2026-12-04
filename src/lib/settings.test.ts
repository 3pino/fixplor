// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { parseFoldersFirst, settings } from './settings.svelte';

describe('フォルダを先に並べるか', () => {
  it('決めていなければ名前の順のときだけ先。決めた分は保存され、ほかの項目は変わらない', () => {
    expect(settings.foldersFirst('name')).toBe(true);
    expect(settings.foldersFirst('size')).toBe(false);
    settings.setFoldersFirst('size', true);
    settings.setFoldersFirst('name', false);
    expect(settings.foldersFirst('size')).toBe(true);
    expect(settings.foldersFirst('name')).toBe(false);
    expect(settings.foldersFirst('modified')).toBe(false);
    expect(JSON.parse(localStorage.getItem('fixplor.foldersFirst')!)).toEqual({ size: true, name: false });
  });

  it('保存した値は、形の合うものだけ読む', () => {
    expect(parseFoldersFirst(null)).toEqual({});
    expect(parseFoldersFirst('[1]')).toEqual({});
    expect(parseFoldersFirst('{"name":false,"kind":"x","other":true,"size":true}')).toEqual({ name: false, size: true });
    expect(parseFoldersFirst('こわれた')).toEqual({});
  });
});
