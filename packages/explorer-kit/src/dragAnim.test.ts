// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DragAnimator,
  MAX_DRAG_FLYERS,
  computeCardOffset,
  readDragDesignTokens,
  selectVisibleFlyerSources,
} from './dragAnim';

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
});
