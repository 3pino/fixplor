import { describe, expect, it } from 'vitest';
import { classifyAlphaPixels } from './alphaBg';
import { isImageName, isSvgName, isTextPreviewName } from './kinds';

describe('SVG', () => {
  it('SVG は画像として扱う（<img> で描く）', () => {
    expect(isImageName('a.svg')).toBe(true);
    expect(isSvgName('A.SVG')).toBe(true);
    expect(isSvgName('a.png')).toBe(false);
    expect(isSvgName('x', 'image/svg+xml')).toBe(true);
  });
});

describe('透過市松模様の色判定', () => {
  it('白いピクセルが多い透過画像は dark、濃い色が多い透過画像は light を返す', () => {
    // 2px 白不透明 + 2px 完全透明 -> dark
    expect(classifyAlphaPixels([255, 255, 255, 255, 250, 250, 250, 255, 0, 0, 0, 0, 0, 0, 0, 0])).toBe('dark');
    // 2px 黒不透明 + 2px 完全透明 -> light
    expect(classifyAlphaPixels([10, 10, 10, 255, 20, 20, 20, 255, 0, 0, 0, 0, 0, 0, 0, 0])).toBe('light');
  });
});

describe('文字と分かる名前', () => {
  it('文字の型か拡張子が分かれば true。分からない拡張子は false（中身で決める）', () => {
    expect(isTextPreviewName('a.rs')).toBe(true);
    expect(isTextPreviewName('a.ahk')).toBe(true);
    expect(isTextPreviewName('a', 'text/plain')).toBe(true);
    expect(isTextPreviewName('a.xyz')).toBe(false);
  });
});
