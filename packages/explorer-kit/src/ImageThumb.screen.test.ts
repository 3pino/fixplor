// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
import ImageThumb from './ImageThumb.svelte';

let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Waits (the delay of the icon) and draws */
const pass = (ms = 100): void => {
  vi.advanceTimersByTime(ms);
  flushSync();
};

// jsdom reads no image: the tests send `load` and `error` themselves
function render(props: { alpha?: boolean; dark?: boolean } = {}) {
  const target = document.createElement('div');
  const fallback = createRawSnippet(() => ({ render: () => '<svg></svg>' }));
  const onload = vi.fn();
  const onerror = vi.fn();
  instance = mount(ImageThumb, { target, props: { src: 'asset://a.png', fallback, onload, onerror, ...props } });
  flushSync();
  const img = target.querySelector('img')!;
  const fire = (type: string) => {
    img.dispatchEvent(new Event(type));
    flushSync();
  };
  /** What is in the tile */
  const shown = () => [...target.children].map((c) => c.tagName.toLowerCase());
  return { img, fire, shown, onload, onerror };
}

describe('ImageThumb', () => {
  it('shows the icon while the image is read, then the image alone', () => {
    const { img, fire, shown, onload } = render();
    expect(img.classList.contains('image-thumb-pending')).toBe(true);
    expect(img.getAttribute('loading')).toBe('lazy');
    pass();
    expect(shown()).toEqual(['img', 'svg']);
    fire('load');
    expect(img.classList.contains('image-thumb-pending')).toBe(false);
    expect(shown()).toEqual(['img']);
    expect(onload).toHaveBeenCalledWith(img);
  });

  it('never draws the icon for an image that is read at once', () => {
    const { fire, shown } = render();
    pass(50);
    expect(shown()).toEqual(['img']);
    fire('load');
    pass();
    expect(shown()).toEqual(['img']);
  });

  it('keeps the icon when the image cannot be read, and brings it back when a later read fails', () => {
    const { img, fire, shown, onerror } = render();
    fire('error');
    pass();
    expect(shown()).toEqual(['img', 'svg']);
    expect(img.classList.contains('image-thumb-pending')).toBe(true);
    fire('load');
    expect(shown()).toEqual(['img']);
    // The address changed (the file was written again) and could not be read
    fire('error');
    expect(shown()).toEqual(['img', 'svg']);
    expect(img.classList.contains('image-thumb-pending')).toBe(true);
    expect(onerror).toHaveBeenCalledTimes(2);
  });

  it('draws the icon only once the tile is near the screen', () => {
    let near: (value: boolean) => void = () => {};
    let disconnected = 0;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private changed: (entries: { target: Element; isIntersecting: boolean }[]) => void) {}
        observe(target: Element) {
          near = (isIntersecting) => this.changed([{ target, isIntersecting }]);
        }
        unobserve() {}
        disconnect() {
          disconnected++;
        }
      },
    );
    const { shown } = render();
    pass(1000);
    expect(shown()).toEqual(['img']);
    // Passed by before the delay ends: nothing is drawn
    near(true);
    pass(50);
    near(false);
    pass(1000);
    expect(shown()).toEqual(['img']);
    near(true);
    pass();
    expect(shown()).toEqual(['img', 'svg']);
    // Nothing is watched once the icon is drawn
    expect(disconnected).toBe(1);
  });
});
