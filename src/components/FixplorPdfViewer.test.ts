// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { expect, it, vi } from 'vitest';
import FixplorPdfViewer from './FixplorPdfViewer.svelte';

const getDocument = vi.hoisted(() => vi.fn());
vi.mock('@3pino/viewer-kit-web/viewers/pdfjs', () => ({ loadPdfjs: async () => ({ getDocument }) }));

it('renders the first page before an adjacent slide becomes visible and shows it only after painting', async () => {
  let finish!: () => void;
  const rendered = new Promise<void>((resolve) => (finish = resolve));
  const render = vi.fn(() => ({ promise: rendered, cancel: vi.fn() }));
  const getPage = vi.fn(async (_page: number) => ({ getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }), render }));
  getDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 2, getPage }), destroy: async () => {} });
  const drawImage = vi.fn();
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  // An offscreen slide never receives an intersecting notification.
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
  });
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(500);
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(700);
  const target = document.createElement('div');
  document.body.append(target);
  const app = mount(FixplorPdfViewer, { target, props: { src: 'fixdav://paper.pdf', alt: 'paper.pdf', active: false } });
  try {
    await vi.waitFor(() => expect(render).toHaveBeenCalled());
    expect(getPage.mock.calls).not.toContainEqual([2]);
    expect(target.querySelector('.pdf-viewer-unpainted')).not.toBeNull();
    expect(target.querySelector('.pdf-viewer-loading')).not.toBeNull();
    expect(drawImage).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => {
      flushSync();
      expect(drawImage).toHaveBeenCalledTimes(1);
      expect(target.querySelector('.pdf-viewer-unpainted, .pdf-viewer-loading')).toBeNull();
    });
  } finally {
    await unmount(app);
    target.remove();
    context.mockRestore();
    width.mockRestore();
    height.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('fits mixed page sizes in both dimensions and restores fit after zooming out', async () => {
  const render = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }));
  const getPage = vi.fn(async (n: number) => ({
    getViewport: ({ scale }: { scale: number }) => n === 1
      ? { width: 400 * scale, height: 1000 * scale }
      : { width: 900 * scale, height: 500 * scale },
    render,
  }));
  getDocument.mockReturnValue({ promise: Promise.resolve({ numPages: 2, getPage }), destroy: async () => {} });
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(500);
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(700);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
  });
  const target = document.createElement('div');
  document.body.append(target);
  const app = mount(FixplorPdfViewer, { target, props: { src: 'sample.pdf', alt: 'sample.pdf', active: true } });
  try {
    const widths = () => [...target.querySelectorAll('canvas')].map((el) => parseFloat(el.style.width));
    await vi.waitFor(() => {
      expect(widths()).toEqual([273.6, 468]);
      expect(target.querySelector('button[aria-label="拡大"]')).not.toBeNull();
    });
    target.querySelector<HTMLButtonElement>('button[aria-label="拡大"]')!.click();
    flushSync();
    expect(target.querySelector('.pdf-viewer-zoomed')).not.toBeNull();
    expect(widths()[1]).toBe(702);
    target.querySelector<HTMLButtonElement>('button[aria-label="縮小"]')!.click();
    flushSync();
    expect(target.querySelector('.pdf-viewer-zoomed')).toBeNull();
    expect(widths()).toEqual([273.6, 468]);
  } finally {
    await unmount(app);
    target.remove();
    context.mockRestore();
    width.mockRestore();
    height.mockRestore();
    vi.unstubAllGlobals();
  }
});
