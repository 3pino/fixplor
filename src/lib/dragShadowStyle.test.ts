import { describe, expect, it } from 'vitest';
import { readDragShadowStyle, rgbStringToHex } from './dragShadowStyle';

describe('dragShadowStyle', () => {
  it('converts rgb and rgba strings into Android hex colors', () => {
    expect(rgbStringToHex('rgb(25, 25, 17)')).toBe('#191911');
    expect(rgbStringToHex('rgba(96, 87, 0, 0.5)')).toBe('#80605700');
    expect(rgbStringToHex('rgb(236 236 225 / 1)')).toBe('#ECECE1');
    expect(rgbStringToHex('oklch(0.5 0.1 104)')).toBeNull();
  });

  it('reads CSS custom properties from :root when available', () => {
    if (typeof document === 'undefined') {
      expect(readDragShadowStyle()).toBeUndefined();
      return;
    }
    const root = document.documentElement;
    root.style.setProperty('--surface', '#ECECE1');
    root.style.setProperty('--surface-2', '#DFDFD3');
    root.style.setProperty('--border', '#CCCBC0');
    root.style.setProperty('--text', '#1C1B13');
    root.style.setProperty('--accent', '#605700');
    root.style.setProperty('--ghost-w', '240px');
    root.style.setProperty('--ghost-h', '46px');
    root.style.setProperty('--ghost-y', '0px');
    root.style.setProperty('--radius-lg', '14px');
    root.style.setProperty('--space-6', '12px');
    root.style.setProperty('--space-5', '10px');
    root.style.setProperty('--fs-base', '14px');
    root.style.setProperty('--grab-ms', '260ms');
    const style = readDragShadowStyle();
    expect(style).toMatchObject({
      bg: '#ECECE1',
      surface2: '#DFDFD3',
      border: '#CCCBC0',
      text: '#1C1B13',
      accent: '#605700',
      widthDp: 240,
      heightDp: 46,
      offsetYDp: 0,
      radiusDp: 14,
      padXDp: 12,
      gapDp: 10,
      textSizeDp: 14,
      grabMs: 260,
    });
  });
});
