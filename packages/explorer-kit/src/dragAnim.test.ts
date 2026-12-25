// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DragAnimator,
  MAX_DRAG_FLYERS,
  computeCardLayout,
  computeCardOffset,
  measureElementDragMetrics,
  readDragDesignTokens,
  selectVisibleFlyerSources,
} from './dragAnim';
import { attachTouchDragCard, computeDragCardBitmapGeometry, computeTouchCardGeometry } from './dragCardImage';

function mockRect(el: HTMLElement, r: Partial<DOMRect>): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: r.left ?? 10,
      top: r.top ?? 20,
      width: r.width ?? 200,
      height: r.height ?? 36,
      right: (r.left ?? 10) + (r.width ?? 200),
      bottom: (r.top ?? 20) + (r.height ?? 36),
      x: r.left ?? 10,
      y: r.top ?? 20,
      toJSON: () => ({}),
    }),
  });
}

describe('DragAnimator', () => {
  let animator: DragAnimator;
  let originalMatchMedia: typeof window.matchMedia;

  beforeEach(() => {
    animator = new DragAnimator();
    originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    });
  });

  afterEach(() => {
    animator.destroy();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: originalMatchMedia,
    });
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('style');
  });

  it('reads drag-design CSS variables from :root', () => {
    const root = document.documentElement;
    root.style.setProperty('--ghost-w', '260px');
    root.style.setProperty('--ghost-h', '50px');
    root.style.setProperty('--ghost-y', '0px');
    root.style.setProperty('--grab-ms', '260ms');
    root.style.setProperty('--into-ms', '260ms');
    root.style.setProperty('--back-ms', '300ms');
    root.style.setProperty('--stagger-ms', '25ms');
    const tokens = readDragDesignTokens();
    expect(tokens.ghostW).toBe(260);
    expect(tokens.ghostH).toBe(50);
    expect(tokens.ghostY).toBe(0);
    expect(tokens.grabMs).toBe(260);
    expect(tokens.intoMs).toBe(260);
    expect(tokens.backMs).toBe(300);
    expect(tokens.staggerMs).toBe(25);
  });

  it('centers card on touch and shifts/flips on mouse', () => {
    const tokens = readDragDesignTokens();
    expect(computeCardOffset(200, 300, 'touch', tokens, 400, 800)).toEqual({
      left: -120,
      top: -23,
    });
    expect(computeCardOffset(100, 100, 'mouse', tokens, 1000, 800)).toEqual({
      left: 18,
      top: 18,
    });
    // Near right/bottom viewport edges: flips to avoid clipping.
    expect(computeCardOffset(950, 790, 'mouse', tokens, 1000, 800)).toEqual({
      left: -258,
      top: -64,
    });
  });

  it('caps flyers to visible viewport elements when many rows are selected', () => {
    const els: HTMLElement[] = [];
    for (let i = 0; i < 50; i++) {
      const el = document.createElement('li');
      document.body.append(el);
      // First 3 offscreen above, next 15 visible, rest below.
      mockRect(el, { top: i < 3 ? -100 : i < 18 ? (i - 3) * 40 : 1200, height: 36 });
      els.push(el);
    }
    const visible = selectVisibleFlyerSources(els, MAX_DRAG_FLYERS, 800, 600);
    expect(visible).toHaveLength(MAX_DRAG_FLYERS);
    expect(visible[0]).toBe(els[3]);
  });

  it('cleans up flyers, ghost, and dragging classes on reset', () => {
    const row = document.createElement('li');
    document.body.append(row);
    mockRect(row, { top: 40, height: 36 });
    row.animate = vi.fn(() => ({ finished: Promise.resolve(), cancel: vi.fn() } as unknown as Animation));
    // jsdom elements lack animate; stub on Element prototype temporarily
    const origAnimate = Element.prototype.animate;
    const cancelSpy = vi.fn();
    Element.prototype.animate = vi.fn(() => ({
      finished: new Promise(() => {}),
      cancel: cancelSpy,
    })) as unknown as typeof Element.prototype.animate;
    try {
      animator.grab({
        x: 150,
        y: 120,
        mode: 'mouse',
        sources: [row],
        iconHtml: '<svg></svg>',
        labelHtml: 'test.txt',
        many: false,
      });
      expect(row.classList.contains('is-dragging')).toBe(true);
      expect(document.querySelectorAll('.flyer')).toHaveLength(1);
      expect(document.querySelector<HTMLElement>('.ghost')?.hidden).toBe(false);

      animator.reset();
      expect(row.classList.contains('is-dragging')).toBe(false);
      expect(document.querySelectorAll('.flyer')).toHaveLength(0);
      expect(document.querySelector<HTMLElement>('.ghost')?.hidden).toBe(true);
      expect(cancelSpy).toHaveBeenCalled();
    } finally {
      Element.prototype.animate = origAnimate;
    }
  });

  it('skips creating flyers when prefers-reduced-motion is enabled', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (q: string) => ({
        matches: q.includes('prefers-reduced-motion'),
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    const row = document.createElement('li');
    document.body.append(row);
    mockRect(row, { top: 40, height: 36 });
    animator.grab({
      x: 150,
      y: 120,
      mode: 'touch',
      sources: [row],
      iconHtml: '<svg></svg>',
      labelHtml: 'memo.txt',
      many: false,
    });
    expect(document.querySelectorAll('.flyer')).toHaveLength(0);
    expect(row.classList.contains('is-dragging')).toBe(true);
    expect(document.querySelector<HTMLElement>('.ghost')?.hidden).toBe(false);
    animator.reset();
    expect(row.classList.contains('is-dragging')).toBe(false);
    expect(document.querySelector<HTMLElement>('.ghost')?.hidden).toBe(true);
  });

  it('restores dimmed rows via restoreRows when a move fails or needs confirmation', () => {
    const row = document.createElement('li');
    document.body.append(row);
    mockRect(row, { top: 40, height: 36 });
    animator.grab({
      x: 150,
      y: 120,
      mode: 'mouse',
      sources: [row],
      iconHtml: '<svg></svg>',
      labelHtml: 'a.txt',
      many: false,
    });
    expect(row.classList.contains('is-dragging')).toBe(true);
    animator.restoreRows();
    expect(row.classList.contains('is-dragging')).toBe(false);
  });

  it('hides .ghost-card in nativeCard mode (Android) so OS shadow never doubles', () => {
    const row = document.createElement('li');
    document.body.append(row);
    mockRect(row, { top: 40, height: 36 });
    animator.grab({
      x: 150,
      y: 120,
      mode: 'touch',
      sources: [row],
      iconHtml: '<svg></svg>',
      labelHtml: 'a.txt',
      many: false,
      nativeCard: true,
    });
    expect(document.querySelector<HTMLElement>('.ghost-card')?.hidden).toBe(true);
    animator.reset();
  });

  it('cleans up card and flyers after dropBack finishes', async () => {
    const row = document.createElement('li');
    document.body.append(row);
    mockRect(row, { top: 40, height: 36 });
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = vi.fn(() => ({
      finished: Promise.resolve(),
      cancel: vi.fn(),
    })) as unknown as typeof Element.prototype.animate;
    try {
      animator.grab({
        x: 150,
        y: 120,
        mode: 'mouse',
        sources: [row],
        iconHtml: '<svg></svg>',
        labelHtml: 'a.txt',
        many: false,
      });
      await animator.dropBack({ x: 200, y: 300 });
      expect(row.classList.contains('is-dragging')).toBe(false);
      expect(document.querySelectorAll('.flyer')).toHaveLength(0);
      expect(document.querySelector<HTMLElement>('.ghost')?.hidden).toBe(true);
      expect(animator.isActive).toBe(false);
    } finally {
      Element.prototype.animate = origAnimate;
    }
  });

  it('hides .ghost in nativeCard mode when prefers-reduced-motion is enabled (M3)', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (q: string) => ({
        matches: q.includes('prefers-reduced-motion'),
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    const row = document.createElement('li');
    document.body.append(row);
    mockRect(row, { top: 40, height: 36 });
    animator.grab({
      x: 150,
      y: 120,
      mode: 'touch',
      sources: [row],
      iconHtml: '<svg></svg>',
      labelHtml: 'a.txt',
      many: false,
      nativeCard: true,
    });
    expect(document.querySelector<HTMLElement>('.ghost')?.hidden).toBe(true);
    expect(document.querySelector<HTMLElement>('.ghost-card')?.hidden).toBe(true);
    animator.reset();
  });

  it('prepares an attached offscreen DOM card for setDragImage (M1)', () => {
    const handle = animator.prepareDragImage({
      iconHtml: '<svg></svg>',
      labelHtml: 'report.txt',
      many: true,
      x: 100,
      y: 100,
    });
    expect(handle).not.toBeNull();
    expect(handle!.element.isConnected).toBe(true);
    expect(handle!.element.className).toBe('ghost-image-wrap');
    expect(handle!.element.querySelector('.ghost-card')?.classList.contains('ghost-many')).toBe(true);
    expect(handle!.offsetX).toBeLessThan(0);
    expect(handle!.offsetY).toBeLessThan(0);
    // L3: Near the bottom of the viewport, prepareDragImage must NOT flip above the cursor.
    const bottomHandle = animator.prepareDragImage({
      iconHtml: '<svg></svg>',
      labelHtml: 'bottom.txt',
      many: false,
      x: 100,
      y: 760,
    });
    expect(bottomHandle!.offsetX).toBe(handle!.offsetX);
    expect(bottomHandle!.offsetY).toBe(handle!.offsetY);
    animator.destroy();
    expect(handle!.element.isConnected).toBe(false);
  });

  it('holds collapsed rows until releaseCollapses() is called (M7)', async () => {
    const row = document.createElement('li');
    document.body.append(row);
    Object.defineProperty(row, 'offsetHeight', { configurable: true, value: 32 });
    const cancelSpy = vi.fn();
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = vi.fn(() => ({
      finished: Promise.resolve(),
      cancel: cancelSpy,
    })) as unknown as typeof Element.prototype.animate;
    try {
      const tok = animator.grab({
        x: 150,
        y: 120,
        mode: 'mouse',
        sources: [row],
        iconHtml: '<svg></svg>',
        labelHtml: 'a.txt',
        many: false,
      });
      await animator.collapseRows([row], tok);
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(row.style.overflow).toBe('hidden');
      animator.releaseCollapses(tok);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(row.style.overflow).toBe('');
    } finally {
      Element.prototype.animate = origAnimate;
    }
  });

  it('keeps newer drag dimmed when an older transfer fails (L2)', async () => {
    const a = document.createElement('li');
    const b = document.createElement('li');
    document.body.append(a, b);
    mockRect(a, { top: 40, height: 36 });
    mockRect(b, { top: 80, height: 36 });
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = vi.fn(() => ({
      finished: Promise.resolve(),
      cancel: vi.fn(),
    })) as unknown as typeof Element.prototype.animate;
    try {
      const tok1 = animator.grab({
        x: 100,
        y: 50,
        mode: 'mouse',
        sources: [a],
        iconHtml: '',
        labelHtml: 'a',
        many: false,
      });
      await animator.dropInto(null, { x: 200, y: 200 }, { keepDimmed: true });
      animator.grab({
        x: 100,
        y: 90,
        mode: 'mouse',
        sources: [b],
        iconHtml: '',
        labelHtml: 'b',
        many: false,
      });
      expect(a.classList.contains('is-dragging')).toBe(true);
      expect(b.classList.contains('is-dragging')).toBe(true);
      animator.restoreRows(tok1);
      expect(a.classList.contains('is-dragging')).toBe(false);
      expect(b.classList.contains('is-dragging')).toBe(true);
    } finally {
      Element.prototype.animate = origAnimate;
    }
  });

  it('returns the real rows themselves, with no end keyframe, so the last frame is the row', async () => {
    const row = document.createElement('li');
    row.setAttribute('style', '--entry-color: red;');
    document.body.append(row);
    mockRect(row, { left: 8, top: 40, width: 540, height: 36 });
    const calls: { el: Element; frames: Keyframe[]; options: KeyframeAnimationOptions; flyers: number; dimmed: boolean }[] = [];
    let finish = () => {};
    const finished = new Promise<void>((r) => (finish = r));
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, frames: Keyframe[], options: KeyframeAnimationOptions) {
      calls.push({ el: this, frames, options, flyers: document.querySelectorAll('.flyer').length, dimmed: row.classList.contains('is-dragging') });
      return { finished, cancel: vi.fn() } as unknown as Animation;
    } as unknown as typeof Element.prototype.animate;
    try {
      animator.grab({ x: 150, y: 120, mode: 'touch', sources: [row], iconHtml: '<svg></svg>', labelHtml: 'a.txt', many: false, nativeCard: true });
      calls.length = 0;
      const done = animator.dropBack({ x: 150, y: 120 });
      const back = calls.find((c) => c.el === row)!;
      // 写し（flyer）を出さず、薄い表示も先にやめる
      expect(back.flyers).toBe(0);
      expect(back.dimmed).toBe(false);
      expect(back.frames).toHaveLength(1);
      expect(back.frames[0].offset).toBe(0);
      expect(back.options.fill).toBe('backwards');
      expect(row.style.zIndex).toBe('3');
      // 戻る途中の行は押せない
      expect(row.style.pointerEvents).toBe('none');
      finish();
      await done;
      expect(row.style.zIndex).toBe('');
      expect(row.style.pointerEvents).toBe('');
      expect(row.style.position).toBe('');
      expect(row.style.getPropertyValue('--entry-color')).toBe('red');
    } finally {
      Element.prototype.animate = origAnimate;
    }
  });

  it('makes the touch card wide, and keeps the picture of the card around the finger', () => {
    const tokens = readDragDesignTokens();
    const origInnerWidth = window.innerWidth;
    try {
      for (const [viewport, width] of [[360, 288], [412, 330], [800, 360]]) {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: viewport });
        expect(computeCardLayout(tokens, { textSize: 14, iconSize: 18 }, 'touch').width).toBe(width);
        // アイコン表示の大きいアイコンは、大きさを保ったまま、幅は変えない
        const grid = computeCardLayout(tokens, { textSize: 14, iconSize: 64 }, 'touch');
        expect(grid).toMatchObject({ width, iconSize: 64 });
        expect(grid.height).toBeGreaterThanOrEqual(64 + 16);
      }
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
    }
    for (const scale of [1.5, 2.625, 2.75, 3.5]) {
      const g = computeTouchCardGeometry(tokens, 314, 46, scale);
      expect(Number.isInteger(g.pixelWidth)).toBe(true);
      expect(g.width * scale).toBeCloseTo(g.pixelWidth, 6);
      expect(g.cardX + 314 / 2).toBeCloseTo(g.hotX, 6);
      expect(g.cardY + 46 / 2).toBeCloseTo(g.hotY + tokens.ghostY, 6);
      // 影と、出現の拡大（1.05）が切れない
      expect(g.cardX).toBeGreaterThanOrEqual(tokens.shadowPad + (314 * (tokens.scalePop - 1)) / 2);
    }
  });

  it('keeps the icon of the touch card on the screen wherever the finger is (portrait and landscape)', () => {
    const tokens = readDragDesignTokens();
    const origInnerWidth = window.innerWidth;
    const row = document.createElement('div');
    document.body.append(row);
    // jsdom には canvas が無い（画像を作れないときと同じ）
    const noCanvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    try {
      for (const viewport of [393, 851]) {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: viewport });
        for (const x of [8, viewport / 2, viewport - 8]) {
          for (const iconSize of [18, 64]) {
            const metrics = attachTouchDragCard({ textSize: 14, iconSize }, { iconHtml: '<svg></svg>', label: 'a.txt', many: false, x })!;
            const { width, height, grabX } = metrics.card!;
            expect(metrics.image).toBeUndefined();
            expect(grabX).toBe(Math.min(width / 2, Math.max(24, x - 8)));
            animator.grab({ x, y: 120, mode: 'touch', sources: [row], iconHtml: '<svg></svg>', labelHtml: 'a.txt', many: false, metrics });
            const card = document.querySelector<HTMLElement>('body > div.ghost > .ghost-card')!;
            const left = x + parseFloat(card.style.left);
            expect(left).toBeCloseTo(x - grabX, 6);
            const layout = computeCardLayout(tokens, metrics, 'touch');
            const glyph = left + layout.padX + (layout.iconBox - iconSize) / 2;
            expect(glyph).toBeGreaterThanOrEqual(0);
            expect(glyph + iconSize).toBeLessThanOrEqual(viewport);

            // OS の影とアプリの中のカードは、指から左端までが同じ
            const g = computeTouchCardGeometry(tokens, width, height, 2.75, grabX);
            expect(g.hotX - g.cardX).toBeCloseTo(grabX, 6);
            const image = { canvas: document.createElement('canvas'), png: 'x', scale: 2.75, viewportWidth: viewport, width: g.width, height: g.height, hotX: g.hotX, hotY: g.hotY, cardWidth: width, cardHeight: height };
            animator.grab({ x, y: 120, mode: 'touch', sources: [row], iconHtml: '<svg></svg>', labelHtml: 'a.txt', many: false, metrics: { ...metrics, image } });
            const imageCard = document.querySelector<HTMLElement>('body > div.ghost > .ghost-card')!;
            expect(x + parseFloat(imageCard.style.left) + g.cardX).toBeCloseTo(x - grabX, 6);
            expect(imageCard.style.translate).toBe('0 -50%');
          }
        }
      }
    } finally {
      noCanvas.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
    }
  });

  it('computes non-negative cursor hotspots for OS drag bitmaps across DPI scales', () => {
    const tokens = readDragDesignTokens();
    for (const s of [1, 1.25, 1.5, 2]) {
      const g = computeDragCardBitmapGeometry(tokens, s);
      expect(g.hotX).toBeGreaterThanOrEqual(0);
      expect(g.hotY).toBeGreaterThanOrEqual(0);
      expect(g.hotX).toBeLessThan(g.width);
      expect(g.hotY).toBeLessThan(g.height);
      expect(g.width).toBeLessThanOrEqual(1024);
      expect(g.height).toBeLessThanOrEqual(512);
    }
  });

  it('matches card text/icon sizes to live row metrics without shrinking during grab', () => {
    const tokens = readDragDesignTokens();
    expect(tokens.scaleStart).toBeGreaterThanOrEqual(1);
    const layout = computeCardLayout(tokens, { textSize: 22, iconSize: 26, fontFamily: 'sans-serif', fontWeight: '500' });
    expect(layout.textSize).toBe(22);
    expect(layout.iconSize).toBe(26);
    expect(layout.iconBox).toBeGreaterThanOrEqual(38);
    expect(layout.height).toBeGreaterThanOrEqual(54);
    expect(layout.width).toBeGreaterThan(tokens.ghostW);

    const row = document.createElement('div');
    row.style.fontSize = '19px';
    row.style.fontWeight = '600';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '22');
    svg.setAttribute('height', '22');
    row.append(svg);
    document.body.append(row);
    const measured = measureElementDragMetrics(row, svg)!;
    expect(measured.textSize).toBe(19);
    expect(measured.iconSize).toBe(22);
    expect(measured.fontWeight).toBe('600');

    animator.grab({
      x: 100,
      y: 100,
      mode: 'touch',
      sources: [row],
      iconHtml: '<svg width="18" height="18"></svg>',
      labelHtml: 'big.txt',
      many: false,
      metrics: measured,
    });
    const card = document.querySelector<HTMLElement>('body > div.ghost > .ghost-card')!;
    const icon = card.querySelector<HTMLElement>('.ghost-icon')!;
    expect(card.style.fontSize).toBe('19px');
    expect(card.style.fontWeight).toBe('600');
    expect(icon.style.getPropertyValue('--ghost-icon-size')).toBe('22px');
    expect(parseFloat(card.style.height)).toBeGreaterThanOrEqual(50);
  });

  it('prevents WebView TextZoom double-scaling across 0.85, 1, 1.3, and 2.0 and caps width at 85% of viewport', () => {
    const origGetComputed = window.getComputedStyle;
    const origInnerWidth = window.innerWidth;
    const root = document.documentElement;
    root.style.setProperty('--fs-base', '14px');
    root.style.setProperty('--ghost-w', '240px');
    root.style.setProperty('--ghost-h', '46px');
    root.style.setProperty('--ghost-icon-size', '18px');
    root.style.setProperty('--ghost-icon-box', '30px');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 412 });
    const row = document.createElement('div');
    row.style.fontSize = '14px';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    row.append(svg);
    document.body.append(row);

    try {
      for (const zoom of [0.85, 1, 1.3, 2]) {
        // Simulate Android WebView TextZoom: computed fontSize is multiplied by zoom.
        window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
          const base = origGetComputed.call(window, el, pseudo);
          const rawFs = (el as HTMLElement).style?.fontSize;
          const proxy = new Proxy(base, {
            get(target, prop) {
              if (prop === 'fontSize') {
                if (rawFs === '100px') return `${100 * zoom}px`;
                if (rawFs === 'var(--fs-base)' || el === row) return `${14 * zoom}px`;
              }
              const val = Reflect.get(target, prop, target);
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
          return proxy;
        }) as typeof window.getComputedStyle;

        const rowVisual = 14 * zoom;
        const measured = measureElementDragMetrics(row, svg)!;
        expect(measured.textSize).toBeCloseTo(rowVisual, 3);
        expect(measured.textZoom).toBeCloseTo(zoom, 3);

        // Missing filename element (e.g. image attachment) still scales with TextZoom.
        const imageMeasured = measureElementDragMetrics(null, svg)!;
        expect(imageMeasured.textSize).toBeCloseTo(rowVisual, 3);
        expect(imageMeasured.textZoom).toBeCloseTo(zoom, 3);

        const tokens = readDragDesignTokens();
        const layout = computeCardLayout(tokens, measured);
        expect(layout.textSize).toBeCloseTo(rowVisual, 3);
        expect(layout.width).toBeLessThanOrEqual(412 * 0.85 + 0.01);
        if (zoom === 2) {
          expect(layout.width).toBeCloseTo(412 * 0.85, 2);
        }

        animator.grab({
          x: 100,
          y: 100,
          mode: 'touch',
          sources: [row],
          iconHtml: '<svg width="18" height="18"></svg>',
          labelHtml: 'photo.png',
          many: false,
          metrics: measured,
        });
        const card = document.querySelector<HTMLElement>('body > div.ghost > .ghost-card')!;
        const writtenCssFontSize = parseFloat(card.style.fontSize);
        // After WebView applies TextZoom to the written px value, it matches the row visually.
        expect(writtenCssFontSize * zoom).toBeCloseTo(rowVisual, 3);
        expect(parseFloat(card.style.getPropertyValue('--ghost-font-size')) * zoom).toBeCloseTo(rowVisual, 3);
        // タッチのカードは画面の幅に合わせて広く、これも 85% を超えない
        const touchWidth = computeCardLayout(tokens, measured, 'touch').width;
        expect(touchWidth).toBeGreaterThanOrEqual(layout.width);
        expect(touchWidth).toBeLessThanOrEqual(412 * 0.85 + 0.01);
        expect(parseFloat(card.style.width)).toBeCloseTo(touchWidth, 2);
      }
    } finally {
      window.getComputedStyle = origGetComputed;
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: origInnerWidth });
    }
  });
});
