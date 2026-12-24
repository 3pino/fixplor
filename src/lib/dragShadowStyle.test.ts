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
    root.style.setProperty('--border', '#CCCBC0');
    root.style.setProperty('--text', '#1C1B13');
    root.style.setProperty('--accent', '#605700');
    root.style.setProperty('--radius-lg', '14px');
    root.style.setProperty('--space-6', '12px');
    root.style.setProperty('--space-4', '8px');
    root.style.setProperty('--space-5', '10px');
    root.style.setProperty('--fs-base', '14px');
    root.style.setProperty('--dur', '0.17s');
    const style = readDragShadowStyle();
    expect(style).toMatchObject({
      bg: '#ECECE1',
      border: '#CCCBC0',
      text: '#1C1B13',
      accent: '#605700',
      radiusDp: 14,
      padXDp: 12,
      padYDp: 8,
      gapDp: 10,
      textSizeDp: 14,
      animDurationMs: 170,
    });
  });
});
