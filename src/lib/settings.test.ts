// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { parseDefaultView, parseFoldersFirst, settings } from './settings.svelte';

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

describe('default view', () => {
  it('starts as details; the chosen one is stored and read back', () => {
    expect(settings.defaultView).toBe('details');
    settings.defaultView = 'grid';
    expect(localStorage.getItem('fixplor.defaultView')).toBe('grid');
    settings.reload();
    expect(settings.defaultView).toBe('grid');
  });

  it('is details when nothing is stored or the value is unknown', () => {
    expect(parseDefaultView(null)).toBe('details');
    expect(parseDefaultView('grid')).toBe('grid');
    expect(parseDefaultView('hologram')).toBe('details');
    expect(parseDefaultView('')).toBe('details');
    localStorage.setItem('fixplor.defaultView', 'hologram');
    settings.reload();
    expect(settings.defaultView).toBe('details');
  });
});
