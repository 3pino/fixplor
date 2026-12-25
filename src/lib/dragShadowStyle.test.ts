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
    root.style.setProperty('--ghost-border-w', '1px');
    root.style.setProperty('--ghost-stack-offset', '4px');
    root.style.setProperty('--ghost-icon-box', '30px');
    root.style.setProperty('--ghost-icon-radius', '8px');
    root.style.setProperty('--ghost-icon-size', '18px');
    root.style.setProperty('--ghost-shadow-pad', '16px');
    root.style.setProperty('--ghost-shadow-spread', '5px');
    root.style.setProperty('--ghost-shadow-y', '4px');
    root.style.setProperty('--ghost-shadow-color', 'rgba(0, 0, 0, 0.28)');
    root.style.setProperty('--grab-ms', '260ms');
    root.style.setProperty('--ghost-scale-start', '0.92');
    root.style.setProperty('--ghost-scale-pop', '1.05');
    root.style.setProperty('--ghost-grab-ratio', '1.25');
    root.style.setProperty('--ghost-grab-start-stop', '0.45');
    root.style.setProperty('--ghost-grab-pop-stop', '0.8');
    const style = readDragShadowStyle();
    expect(style).toMatchObject({
      bg: '#ECECE1',
      surface2: '#DFDFD3',
      border: '#CCCBC0',
      text: '#1C1B13',
      accent: '#605700',
      shadow: '#47000000',
      widthDp: 240,
      heightDp: 46,
      offsetYDp: 0,
      radiusDp: 14,
      padXDp: 12,
      gapDp: 10,
      textSizeDp: 14,
      borderWidthDp: 1,
      stackOffsetDp: 4,
      iconTileSizeDp: 30,
      iconTileRadiusDp: 8,
      iconSizeDp: 18,
      shadowPadDp: 16,
      shadowSpreadDp: 5,
      shadowOffsetYDp: 4,
      grabMs: 260,
      animStartScale: 0.92,
      animPopScale: 1.05,
      animTotalRatio: 1.25,
      animStartStop: 0.45,
      animPopStop: 0.8,
    });

    // Live measured row metrics expand card dimensions without shrinking text/icon.
    const scaled = readDragShadowStyle({ textSize: 21, iconSize: 24 });
    expect(scaled?.textSizeDp).toBe(21);
    expect(scaled?.iconSizeDp).toBe(24);
    expect(scaled?.iconTileSizeDp).toBeGreaterThanOrEqual(36);
    expect(scaled?.heightDp).toBeGreaterThanOrEqual(52);
    expect(scaled?.widthDp).toBeGreaterThan(240);

    // OS card receives exact visual text size across TextZoom multipliers 0.85, 1, 1.3, 2.0.
    for (const zoom of [0.85, 1, 1.3, 2]) {
      const s = readDragShadowStyle({ textSize: 14 * zoom, iconSize: 18 })!;
      expect(s.textSizeDp).toBeCloseTo(14 * zoom, 3);
      expect(s.iconSizeDp).toBe(18);
    }

    // カードの画像は、大きさを決める値と一緒にそのまま渡す（canvas は送らない）
    const image = { png: 'iVBOR', scale: 2.75, viewportWidth: 393, width: 369, height: 88, hotX: 184.5, hotY: 44, cardWidth: 314, cardHeight: 46, canvas: {} };
    const card = { width: 314, height: 46, grabX: 41 };
    const withImage = readDragShadowStyle({ textSize: 14, iconSize: 18, textZoom: 1, textRatio: 1, card, image })!;
    expect(withImage).toMatchObject({
      cardPng: 'iVBOR',
      cardScale: 2.75,
      viewportWidthCss: 393,
      cardHotXCss: 184.5,
      cardHotYCss: 44,
      cardWidthCss: 314,
      cardHeightCss: 46,
      widthDp: 314,
      heightDp: 46,
      rowTextSizeCss: 14,
      rowTextRatio: 1,
      rowIconSizeCss: 18,
      textZoom: 1,
    });
    expect(JSON.stringify(withImage)).not.toContain('canvas');

    // 画像を作れないときも、同じ幅と位置にする
    const noImage = readDragShadowStyle({ textSize: 14, iconSize: 18, card })!;
    expect(noImage).toMatchObject({ widthDp: 314, heightDp: 46, cardGrabXDp: 41, cardWidthCss: 314, cardHeightCss: 46 });
    expect(noImage.cardPng).toBeUndefined();
  });
});
